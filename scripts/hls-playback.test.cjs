const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const test = require('node:test');
const { runInNewContext } = require('node:vm');
const ts = require('typescript');

const exportsObject = {};
runInNewContext(
    ts.transpileModule(readFileSync(resolve(__dirname, '../src/common/hlsPlayback.ts'), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText,
    { exports: exportsObject },
);
const { chooseHlsPlayback } = exportsObject;

test('HLS 保留 MSE 路径，MSE 不可用时根据原生能力回退', () => {
    const webkit = { canPlayType: (type) => (type === 'application/x-mpegURL' ? 'maybe' : '') };
    assert.equal(chooseHlsPlayback(webkit, true, true), 'mse');
    assert.equal(chooseHlsPlayback(webkit, false), 'native');
    assert.equal(chooseHlsPlayback(webkit, false, true), 'unsupported');
    assert.equal(chooseHlsPlayback({ canPlayType: () => '' }, false), 'unsupported');
});
