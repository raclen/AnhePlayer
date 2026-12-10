//! WMA 转码缓存的 LRU 索引（纯内存、无 FS 依赖，便于非 UI 单元测试）。
//!
//! 只负责“记录条目 + 计算淘汰名单”，真正的文件删除由调用方执行，
//! 这样活跃条目（正在播放/正在转码）可以被排除在淘汰名单之外。

use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CacheEntry {
    pub path: String,
    pub bytes: u64,
    /// 最后使用时间（Unix 秒），用于 LRU 排序。
    pub last_used: u64,
}

pub struct CacheIndex {
    max_bytes: u64,
    entries: HashMap<String, CacheEntry>,
}

impl CacheIndex {
    pub fn new(max_bytes: u64) -> Self {
        Self {
            max_bytes: max_bytes.max(1),
            entries: HashMap::new(),
        }
    }

    pub fn max_bytes(&self) -> u64 {
        self.max_bytes
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn total_bytes(&self) -> u64 {
        self.entries.values().map(|entry| entry.bytes).sum()
    }

    pub fn get(&self, key: &str) -> Option<&CacheEntry> {
        self.entries.get(key)
    }

    pub fn record(&mut self, key: &str, path: String, bytes: u64, now: u64) {
        self.entries.insert(
            key.to_string(),
            CacheEntry {
                path,
                bytes,
                last_used: now,
            },
        );
    }

    pub fn touch(&mut self, key: &str, now: u64) {
        if let Some(entry) = self.entries.get_mut(key) {
            entry.last_used = now;
        }
    }

    pub fn remove(&mut self, key: &str) -> Option<CacheEntry> {
        self.entries.remove(key)
    }

    /// 计算超出预算时需要淘汰的条目（最久未使用优先）。
    ///
    /// `keep` 是本次刚生成的 key；`is_active` 命中的条目（正在播放等）不会被淘汰。
    /// 如果所有候选都在活跃状态，返回空列表，宁可暂时超预算也不删正在使用/转码的文件。
    pub fn plan_eviction(
        &self,
        keep: &str,
        is_active: impl Fn(&CacheEntry) -> bool,
    ) -> Vec<(String, CacheEntry)> {
        let over = self.total_bytes().saturating_sub(self.max_bytes);
        if over == 0 {
            return Vec::new();
        }

        let mut candidates: Vec<(String, CacheEntry)> = self
            .entries
            .iter()
            .filter(|(key, entry)| key.as_str() != keep && !is_active(entry))
            .map(|(key, entry)| (key.clone(), entry.clone()))
            .collect();
        candidates.sort_by(|left, right| {
            left.1
                .last_used
                .cmp(&right.1.last_used)
                .then_with(|| left.0.cmp(&right.0))
        });

        let mut freed = 0u64;
        let mut victims = Vec::new();
        for (key, entry) in candidates {
            if freed >= over {
                break;
            }
            freed = freed.saturating_add(entry.bytes);
            victims.push((key, entry));
        }
        victims
    }

    pub fn apply_eviction(&mut self, victims: &[(String, CacheEntry)]) {
        for (key, _) in victims {
            self.entries.remove(key);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn total_bytes_and_touch() {
        let mut index = CacheIndex::new(100);
        index.record("a", "a.flac".into(), 40, 1);
        index.record("b", "b.flac".into(), 50, 2);
        assert_eq!(index.total_bytes(), 90);
        assert_eq!(index.len(), 2);

        index.touch("a", 10);
        assert_eq!(index.get("a").unwrap().last_used, 10);
    }

    #[test]
    fn eviction_picks_least_recently_used() {
        let mut index = CacheIndex::new(100);
        index.record("a", "a.flac".into(), 40, 1);
        index.record("b", "b.flac".into(), 40, 2);
        index.record("c", "c.flac".into(), 40, 3);

        let victims = index.plan_eviction("c", |_| false);
        assert_eq!(
            victims
                .iter()
                .map(|(key, _)| key.as_str())
                .collect::<Vec<_>>(),
            vec!["a"]
        );
        index.apply_eviction(&victims);
        assert_eq!(index.total_bytes(), 80);
        assert!(index.get("a").is_none());
    }

    #[test]
    fn keep_and_active_entries_are_never_evicted() {
        let mut index = CacheIndex::new(50);
        index.record("active", "active.flac".into(), 40, 1);
        index.record("keep", "keep.flac".into(), 40, 2);
        index.record("stale", "stale.flac".into(), 40, 3);

        // keep 是本次刚生成的条目，active 正在播放；只能淘汰 stale。
        let victims = index.plan_eviction("keep", |entry| entry.path == "active.flac");
        assert_eq!(
            victims
                .iter()
                .map(|(key, _)| key.as_str())
                .collect::<Vec<_>>(),
            vec!["stale"]
        );
    }

    #[test]
    fn all_active_keeps_over_budget_instead_of_deleting_playing_file() {
        let mut index = CacheIndex::new(10);
        index.record("a", "a.flac".into(), 40, 1);
        index.record("b", "b.flac".into(), 40, 2);

        let victims = index.plan_eviction("b", |_| true);
        assert!(victims.is_empty());
        assert_eq!(index.total_bytes(), 80);
    }

    #[test]
    fn unchanged_and_remove_are_idempotent() {
        let mut index = CacheIndex::new(100);
        index.record("a", "a.flac".into(), 40, 1);
        assert!(index.plan_eviction("a", |_| false).is_empty());
        assert!(index.remove("a").is_some());
        assert!(index.remove("a").is_none());
        assert!(index.is_empty());
    }

    #[test]
    fn multiple_victims_until_under_budget() {
        let mut index = CacheIndex::new(100);
        for (key, used) in [("a", 1), ("b", 2), ("c", 3), ("d", 4)] {
            index.record(key, format!("{key}.flac"), 40, used);
        }
        let victims = index.plan_eviction("d", |_| false);
        assert_eq!(
            victims
                .iter()
                .map(|(key, _)| key.as_str())
                .collect::<Vec<_>>(),
            vec!["a", "b"]
        );
    }

    #[test]
    fn eviction_ignores_zero_byte_entries_but_removes_them_when_needed() {
        let mut index = CacheIndex::new(50);
        index.record("zero", "zero.flac".into(), 0, 0);
        index.record("a", "a.flac".into(), 40, 5);
        index.record("b", "b.flac".into(), 40, 6);
        let victims = index.plan_eviction("b", |_| false);
        // 0 字节条目腾不出空间，但会作为最旧条目被顺带删掉。
        assert_eq!(
            victims
                .iter()
                .map(|(key, _)| key.as_str())
                .collect::<Vec<_>>(),
            vec!["zero", "a"]
        );
    }
}
