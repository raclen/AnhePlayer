// 独立 ICY 音频读取器：按 icy-metaint 剥离元数据块，只把音频字节交给上层。
//
// 构造方应在 HTTP 响应头阶段验证 `0 < interval <= 1 MiB`；本模块仍对
// `interval == 0` 做直通兜底，避免误用时把普通音频当成 ICY 流解析。

use std::io::{self, Read};

const MAX_INTERVAL: usize = 1024 * 1024;
const MAX_TITLE_CHARS: usize = 256;

enum State {
    Audio(usize),
    MetadataLength,
    Metadata { remaining: usize },
    Passthrough,
    Eof,
}

pub(super) struct IcyStream<R, F> {
    inner: R,
    interval: usize,
    state: State,
    metadata: Vec<u8>,
    last_title: Option<String>,
    on_title: F,
}

impl<R: Read, F: FnMut(String)> IcyStream<R, F> {
    pub(super) fn new(inner: R, interval: usize, on_title: F) -> Self {
        debug_assert!(interval <= MAX_INTERVAL);
        Self {
            inner,
            interval,
            state: if interval == 0 {
                State::Passthrough
            } else {
                State::Audio(interval)
            },
            metadata: Vec::new(),
            last_title: None,
            on_title,
        }
    }

    fn finish_metadata_block(&mut self) {
        let range = find_stream_title_range(&self.metadata);
        let mut clear = false;
        let mut title = None;
        if let Some((start, end)) = range {
            if start == end {
                clear = true;
            } else {
                // UTF-8 优先；失败时按 Windows-1252/Latin-1 保守降级。
                let decoded = decode_title(&self.metadata[start..end]);
                title = clean_title(&decoded);
            }
        }
        self.metadata.clear();

        if clear {
            self.emit_clear();
        } else if let Some(title) = title {
            self.emit_title(title);
        }
        // 非空但清理后为空的字段视为乱码，忽略，不清掉当前标题。
    }

    fn emit_title(&mut self, title: String) {
        if self.last_title.as_deref() == Some(title.as_str()) {
            return;
        }
        self.last_title = Some(title.clone());
        (self.on_title)(title);
    }

    fn emit_clear(&mut self) {
        // 显式空标题也要通知上层清除；连续的重复空标题只通知一次。
        if self.last_title.as_deref() == Some("") {
            return;
        }
        self.last_title = Some(String::new());
        (self.on_title)(String::new());
    }
}

impl<R: Read, F: FnMut(String)> Read for IcyStream<R, F> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if buffer.is_empty() {
            return Ok(0);
        }

        let mut written = 0usize;
        loop {
            match self.state {
                State::Passthrough => {
                    return match self.inner.read(buffer) {
                        Ok(0) => {
                            self.state = State::Eof;
                            Ok(0)
                        }
                        Ok(count) => Ok(count),
                        Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                        Err(error) => Err(error),
                    };
                }
                State::Eof => return Ok(written),
                State::Audio(remaining) => {
                    if remaining == 0 {
                        self.state = State::MetadataLength;
                        if written > 0 {
                            return Ok(written);
                        }
                        continue;
                    }

                    let available = buffer.len() - written;
                    let want = remaining.min(available);
                    let count = match self.inner.read(&mut buffer[written..written + want]) {
                        Ok(0) => {
                            self.state = State::Eof;
                            return Ok(written);
                        }
                        Ok(count) => count,
                        Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                        Err(error) => return Err(error),
                    };
                    written += count;
                    let left = remaining - count;
                    self.state = if left == 0 {
                        State::MetadataLength
                    } else {
                        State::Audio(left)
                    };
                    // 音频随到随交付，不为了等元数据而阻塞本次读取。
                    return Ok(written);
                }
                State::MetadataLength => {
                    let mut byte = [0u8; 1];
                    match self.inner.read(&mut byte) {
                        Ok(0) => {
                            self.state = State::Eof;
                            return Ok(written);
                        }
                        Ok(_) => {}
                        Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                        Err(error) => return Err(error),
                    }

                    // 长度字节的单位是 16 字节，最大 255 * 16 = 4080 字节。
                    let length = byte[0] as usize * 16;
                    if length == 0 {
                        self.state = State::Audio(self.interval);
                        if written > 0 {
                            return Ok(written);
                        }
                        continue;
                    }

                    self.metadata.clear();
                    self.metadata.reserve(length);
                    self.state = State::Metadata { remaining: length };
                    if written > 0 {
                        return Ok(written);
                    }
                }
                State::Metadata { remaining } => {
                    let mut scratch = [0u8; 256];
                    let want = remaining.min(scratch.len());
                    let count = match self.inner.read(&mut scratch[..want]) {
                        Ok(0) => {
                            self.state = State::Eof;
                            return Ok(written);
                        }
                        Ok(count) => count,
                        Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                        Err(error) => return Err(error),
                    };
                    self.metadata.extend_from_slice(&scratch[..count]);
                    let left = remaining - count;
                    if left == 0 {
                        self.finish_metadata_block();
                        self.state = State::Audio(self.interval);
                        if written > 0 {
                            return Ok(written);
                        }
                        continue;
                    }
                    self.state = State::Metadata { remaining: left };
                    if written > 0 {
                        return Ok(written);
                    }
                }
            }
        }
    }
}

fn trim_ascii_whitespace(mut bytes: &[u8]) -> &[u8] {
    while bytes.first().is_some_and(u8::is_ascii_whitespace) {
        bytes = &bytes[1..];
    }
    while bytes.last().is_some_and(u8::is_ascii_whitespace) {
        bytes = &bytes[..bytes.len() - 1];
    }
    bytes
}

/// 只按字段边界查找 StreamTitle 的引号值，避免把 StreamUrl 等字段中的
/// `StreamTitle=...` 文本误当成标题。
fn find_stream_title_range(block: &[u8]) -> Option<(usize, usize)> {
    let mut position = 0usize;
    while position < block.len() {
        while position < block.len()
            && (block[position] == b';'
                || block[position] == 0
                || block[position].is_ascii_whitespace())
        {
            position += 1;
        }
        if position >= block.len() {
            break;
        }

        let key_start = position;
        while position < block.len()
            && block[position] != b'='
            && block[position] != b';'
            && block[position] != 0
        {
            position += 1;
        }
        if position >= block.len() || block[position] != b'=' {
            while position < block.len() && block[position] != b';' && block[position] != 0 {
                position += 1;
            }
            continue;
        }

        let key = trim_ascii_whitespace(&block[key_start..position]);
        let is_title = key.eq_ignore_ascii_case(b"StreamTitle");
        position += 1;
        while position < block.len() && block[position].is_ascii_whitespace() {
            position += 1;
        }
        if position >= block.len() {
            return None;
        }

        let quote = block[position];
        if quote != b'\'' && quote != b'"' {
            // 只接受带引号的值；避免把其他字段的裸值当成标题。
            if is_title {
                return None;
            }
            while position < block.len() && block[position] != b';' && block[position] != 0 {
                position += 1;
            }
            continue;
        }

        position += 1;
        let value_start = position;
        let mut closing = None;
        while position < block.len() {
            if block[position] == quote {
                let mut next = position + 1;
                while next < block.len() && block[next].is_ascii_whitespace() {
                    next += 1;
                }
                // 标题内部允许出现撇号，只有后面紧跟字段分隔符或结尾才算闭合。
                if next >= block.len() || block[next] == b';' || block[next] == 0 {
                    closing = Some(position);
                    break;
                }
            }
            position += 1;
        }

        let Some(value_end) = closing else {
            // 引号未闭合等异常字段整块忽略，不拼接后续内容。
            return None;
        };
        if is_title {
            return Some((value_start, value_end));
        }

        position = value_end + 1;
        while position < block.len() && block[position] != b';' && block[position] != 0 {
            position += 1;
        }
    }
    None
}

fn decode_title(bytes: &[u8]) -> String {
    match std::str::from_utf8(bytes) {
        Ok(text) => text.to_owned(),
        Err(_) => bytes.iter().map(|byte| cp1252_char(*byte)).collect(),
    }
}

fn cp1252_char(byte: u8) -> char {
    match byte {
        0x80 => '\u{20AC}',
        0x82 => '\u{201A}',
        0x83 => '\u{0192}',
        0x84 => '\u{201E}',
        0x85 => '\u{2026}',
        0x86 => '\u{2020}',
        0x87 => '\u{2021}',
        0x88 => '\u{02C6}',
        0x89 => '\u{2030}',
        0x8A => '\u{0160}',
        0x8B => '\u{2039}',
        0x8C => '\u{0152}',
        0x8E => '\u{017D}',
        0x91 => '\u{2018}',
        0x92 => '\u{2019}',
        0x93 => '\u{201C}',
        0x94 => '\u{201D}',
        0x95 => '\u{2022}',
        0x96 => '\u{2013}',
        0x97 => '\u{2014}',
        0x98 => '\u{02DC}',
        0x99 => '\u{2122}',
        0x9A => '\u{0161}',
        0x9B => '\u{203A}',
        0x9C => '\u{0153}',
        0x9E => '\u{017E}',
        0x9F => '\u{0178}',
        // Windows-1252 未定义的码位，按乱码处理并在后续清理中丢弃。
        0x81 | 0x8D | 0x8F | 0x90 | 0x9D => '\u{FFFD}',
        _ => char::from(byte),
    }
}

fn is_format_control(character: char) -> bool {
    matches!(
        character,
        '\u{200B}'..='\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2060}'..='\u{2064}'
            | '\u{2066}'..='\u{2069}'
            | '\u{FEFF}'
    )
}

fn clean_title(raw: &str) -> Option<String> {
    let mut cleaned = String::with_capacity(raw.len().min(512));
    let mut count = 0usize;
    let mut pending_space = false;

    for character in raw.chars() {
        if character == '\u{FFFD}' || is_format_control(character) || character.is_control() {
            if character.is_whitespace() && !cleaned.is_empty() {
                pending_space = true;
            }
            continue;
        }
        if character.is_whitespace() {
            if !cleaned.is_empty() {
                pending_space = true;
            }
            continue;
        }

        if pending_space {
            cleaned.push(' ');
            count += 1;
            pending_space = false;
            if count >= MAX_TITLE_CHARS {
                break;
            }
        }

        cleaned.push(character);
        count += 1;
        if count >= MAX_TITLE_CHARS {
            break;
        }
    }

    while cleaned.ends_with(' ') {
        cleaned.pop();
    }
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    struct ChunkedReader {
        data: Vec<u8>,
        position: usize,
        max_chunk: usize,
    }

    impl ChunkedReader {
        fn new(data: Vec<u8>, max_chunk: usize) -> Self {
            Self {
                data,
                position: 0,
                max_chunk: max_chunk.max(1),
            }
        }
    }

    impl Read for ChunkedReader {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            if buffer.is_empty() || self.position >= self.data.len() {
                return Ok(0);
            }
            let count = buffer
                .len()
                .min(self.max_chunk)
                .min(self.data.len() - self.position);
            buffer[..count].copy_from_slice(&self.data[self.position..self.position + count]);
            self.position += count;
            Ok(count)
        }
    }

    fn metadata_payload(payload: &[u8]) -> Vec<u8> {
        let units = payload.len().div_ceil(16);
        let mut block = Vec::with_capacity(1 + units * 16);
        block.push(units as u8);
        block.extend_from_slice(payload);
        block.resize(1 + units * 16, 0);
        block
    }

    fn title_block(title: &str) -> Vec<u8> {
        metadata_payload(format!("StreamTitle='{title}';").as_bytes())
    }

    fn read_all<R: Read>(mut reader: R) -> Vec<u8> {
        let mut output = Vec::new();
        let mut buffer = [0u8; 7];
        loop {
            let count = reader.read(&mut buffer).expect("read should succeed");
            if count == 0 {
                break;
            }
            output.extend_from_slice(&buffer[..count]);
            assert!(output.len() < 1024 * 1024, "读取未在有限输入上结束");
        }
        output
    }

    #[test]
    fn strips_metadata_and_keeps_audio_contiguous() {
        let mut input = Vec::new();
        input.extend_from_slice(b"abcde");
        input.extend(title_block("Hello"));
        input.extend_from_slice(b"fghij");
        input.push(0);
        input.extend_from_slice(b"klmno");

        let (audio, titles) = {
            let mut titles = Vec::new();
            let mut stream = IcyStream::new(ChunkedReader::new(input, 1024), 5, |title| {
                titles.push(title)
            });
            let audio = read_all(&mut stream);
            (audio, titles)
        };

        assert_eq!(audio, b"abcdefghijklmno");
        assert_eq!(titles, ["Hello"]);
    }

    #[test]
    fn supports_one_byte_inner_reads_and_one_byte_output_buffers() {
        let mut input = Vec::new();
        input.extend_from_slice(b"1234");
        input.extend(title_block("分块标题 ♪"));
        input.extend_from_slice(b"5678");
        input.push(0);
        input.extend_from_slice(b"90");

        let (audio, titles) = {
            let mut titles = Vec::new();
            let mut stream =
                IcyStream::new(ChunkedReader::new(input, 1), 4, |title| titles.push(title));
            let mut audio = Vec::new();
            let mut one = [0u8; 1];
            loop {
                let count = stream.read(&mut one).expect("read should succeed");
                if count == 0 {
                    break;
                }
                audio.push(one[0]);
                assert!(audio.len() <= 16);
            }
            (audio, titles)
        };

        assert_eq!(audio, b"1234567890");
        assert_eq!(titles, ["分块标题 ♪"]);
    }

    #[test]
    fn clears_empty_titles_and_filters_adjacent_duplicates() {
        let mut input = Vec::new();
        input.extend_from_slice(b"aa");
        input.extend(title_block("Same"));
        input.extend_from_slice(b"bb");
        input.extend(title_block("Same"));
        input.extend_from_slice(b"cc");
        input.extend(title_block(""));
        input.extend_from_slice(b"dd");
        input.extend(title_block(""));
        input.extend_from_slice(b"ee");
        input.extend(title_block("Other"));
        input.extend_from_slice(b"ff");

        let (audio, titles) = {
            let mut titles = Vec::new();
            let mut stream =
                IcyStream::new(ChunkedReader::new(input, 3), 2, |title| titles.push(title));
            let audio = read_all(&mut stream);
            (audio, titles)
        };

        assert_eq!(audio, b"aabbccddeeff");
        assert_eq!(titles, ["Same", "", "Other"]);
    }

    #[test]
    fn first_empty_title_notifies_clear_only_once() {
        let mut input = Vec::new();
        input.extend_from_slice(b"a");
        input.extend(title_block(""));
        input.extend_from_slice(b"b");
        input.extend(title_block(""));
        input.extend_from_slice(b"c");

        let (audio, titles) = {
            let mut titles = Vec::new();
            let mut stream =
                IcyStream::new(ChunkedReader::new(input, 1), 1, |title| titles.push(title));
            let audio = read_all(&mut stream);
            (audio, titles)
        };

        assert_eq!(audio, b"abc");
        assert_eq!(titles, [""]);
    }

    #[test]
    fn ignores_missing_or_garbage_title_fields_without_clearing() {
        let mut input = Vec::new();
        input.extend_from_slice(b"a");
        input.extend(title_block("Keep"));
        input.extend_from_slice(b"b");
        input.extend(metadata_payload(b"StreamUrl='http://example.test/';"));
        input.extend_from_slice(b"c");
        input.extend(metadata_payload(b"StreamTitle='\x81';"));
        input.extend_from_slice(b"d");
        input.extend(title_block("Next"));
        input.extend_from_slice(b"e");

        let (audio, titles) = {
            let mut titles = Vec::new();
            let mut stream =
                IcyStream::new(ChunkedReader::new(input, 2), 1, |title| titles.push(title));
            let audio = read_all(&mut stream);
            (audio, titles)
        };

        assert_eq!(audio, b"abcde");
        assert_eq!(titles, ["Keep", "Next"]);
    }

    #[test]
    fn decodes_utf8_and_falls_back_for_non_utf8_titles() {
        let mut fallback_payload = b"StreamTitle='Caf".to_vec();
        fallback_payload.push(0xE9);
        fallback_payload.extend_from_slice(b"';");

        let mut input = Vec::new();
        input.extend_from_slice(b"x");
        input.extend(title_block("风宝"));
        input.extend_from_slice(b"y");
        input.extend(metadata_payload(&fallback_payload));
        input.extend_from_slice(b"z");

        let (audio, titles) = {
            let mut titles = Vec::new();
            let mut stream =
                IcyStream::new(ChunkedReader::new(input, 8), 1, |title| titles.push(title));
            let audio = read_all(&mut stream);
            (audio, titles)
        };

        assert_eq!(audio, b"xyz");
        assert_eq!(titles, ["风宝", "Café"]);
    }

    #[test]
    fn cleans_controls_collapses_spaces_and_limits_length() {
        let long_title = "长".repeat(MAX_TITLE_CHARS + 40);
        let mut input = Vec::new();
        input.extend_from_slice(b"1");
        input.extend(metadata_payload(
            format!("StreamTitle=' A \0B\nC  D ';").as_bytes(),
        ));
        input.extend_from_slice(b"2");
        input.extend(title_block(&long_title));
        input.extend_from_slice(b"3");

        let (audio, titles) = {
            let mut titles = Vec::new();
            let mut stream =
                IcyStream::new(ChunkedReader::new(input, 4), 1, |title| titles.push(title));
            let audio = read_all(&mut stream);
            (audio, titles)
        };

        assert_eq!(audio, b"123");
        assert_eq!(titles.len(), 2);
        assert_eq!(titles[0], "A B C D");
        assert_eq!(titles[1].chars().count(), MAX_TITLE_CHARS);
        assert_eq!(
            titles[1],
            long_title.chars().take(MAX_TITLE_CHARS).collect::<String>()
        );
    }

    #[test]
    fn handles_truncated_audio_and_metadata_without_hanging() {
        let mut truncated_metadata = Vec::new();
        truncated_metadata.extend_from_slice(b"abc");
        truncated_metadata.push(2);
        truncated_metadata.extend_from_slice(b"StreamTi");

        let truncated_metadata_audio = read_all(IcyStream::new(
            ChunkedReader::new(truncated_metadata, 1),
            3,
            |_| {},
        ));
        assert_eq!(truncated_metadata_audio, b"abc");

        let truncated_audio = read_all(IcyStream::new(
            ChunkedReader::new(b"ab".to_vec(), 1),
            5,
            |_| {},
        ));
        assert_eq!(truncated_audio, b"ab");

        let no_length_byte = read_all(IcyStream::new(
            ChunkedReader::new(b"abcd".to_vec(), 1),
            4,
            |_| {},
        ));
        assert_eq!(no_length_byte, b"abcd");
    }

    #[test]
    fn empty_output_buffer_returns_zero_without_consuming() {
        let mut input = Vec::new();
        input.extend_from_slice(b"audio");
        input.extend(title_block("Title"));

        let (audio, titles) = {
            let mut titles = Vec::new();
            let mut stream =
                IcyStream::new(ChunkedReader::new(input, 1), 5, |title| titles.push(title));
            let mut empty = [];
            assert_eq!(stream.read(&mut empty).expect("empty read"), 0);
            let audio = read_all(&mut stream);
            (audio, titles)
        };

        assert_eq!(audio, b"audio");
        assert_eq!(titles, ["Title"]);
    }

    #[test]
    fn interval_zero_is_a_defensive_passthrough() {
        let (audio, titles) = {
            let mut titles = Vec::new();
            let mut stream =
                IcyStream::new(ChunkedReader::new(b"plain audio".to_vec(), 3), 0, |title| {
                    titles.push(title)
                });
            let audio = read_all(&mut stream);
            (audio, titles)
        };

        assert_eq!(audio, b"plain audio");
        assert!(titles.is_empty());
    }

    #[test]
    fn title_parser_respects_field_boundaries_and_quotes() {
        let block = b"StreamUrl='StreamTitle=Fake';StreamTitle='Rock 'n' Roll';";
        let (start, end) = find_stream_title_range(block).expect("title range");
        assert_eq!(&block[start..end], b"Rock 'n' Roll");

        assert_eq!(
            find_stream_title_range(b"XStreamTitle='Fake';StreamUrl='x';"),
            None
        );
        assert_eq!(find_stream_title_range(b"StreamTitle=Unquoted;"), None);
        assert_eq!(find_stream_title_range(b"StreamTitle='NeverClosed"), None);
        assert_eq!(
            find_stream_title_range(b"\0 StreamTitle = 'Spaced' ;\0"),
            Some((17, 23))
        );
        assert_eq!(
            find_stream_title_range(b"StreamTitle=\"Double\";"),
            Some((13, 19))
        );
    }
}
