import test from 'node:test'
import assert from 'node:assert/strict'
import { stripLocalFileLinks } from '../src/outbound-text.mjs'

const windows = 'D:/work/My Project/output/final report.zip'
const unc = String.raw`\\office-nas\shared files\reports\report.docx`

for (const [name, destination] of [
  ['Windows drive with spaces', windows],
  ['Windows backslashes', String.raw`C:\Users\Alice\My Documents\report.zip`],
  ['UNC', unc],
  ['POSIX absolute', '/home/alice/exports/final report.zip'],
  ['file URI', 'file:///C:/Users/Alice/My%20Documents/report.zip'],
  ['UNC file URI', 'file://nas/share/report.zip'],
  ['VS Code local file URI', 'vscode://file/C:/work/project/main.mjs:12'],
  ['VS Code Insiders local file URI', 'vscode-insiders://file/C:/My%20Project/main.mjs:12:3'],
  ['sandbox local file URI', 'sandbox:/mnt/data/report.zip'],
  ['dot relative', './out/report.zip'],
  ['parent relative', '../out/report.zip'],
  ['bare relative filename', 'report.zip'],
  ['relative directories', 'exports/2026/report.zip'],
]) {
  test(`local Markdown link becomes its label: ${name}`, () => {
    assert.equal(stripLocalFileLinks(`请下载[最终文件](<${destination}>)。`), '请下载最终文件。')
    assert.equal(stripLocalFileLinks(`请下载[最终文件](${destination})。`), '请下载最终文件。')
  })
}

test('line fragments and colon locations do not leak destination suffixes', () => {
  for (const suffix of ['#L12', '#L12-L30', ':12', ':12:3']) {
    assert.equal(stripLocalFileLinks(`[源代码](<D:/My Project/src/main.mjs${suffix}>)`), '源代码')
    assert.equal(stripLocalFileLinks(`[源代码](../src/main.mjs${suffix})`), '源代码')
  }
})

test('local image links use readable alt text, with filename fallback for empty labels', () => {
  assert.equal(stripLocalFileLinks('结果：![对比图](</tmp/chart output.png>)'), '结果：对比图')
  assert.equal(stripLocalFileLinks('![](file:///tmp/chart%20output.png)'), 'chart output.png')
  assert.equal(stripLocalFileLinks('[](./report.zip)'), 'report.zip')
})

test('balanced parentheses, escaped labels and optional titles consume whole local links', () => {
  assert.equal(stripLocalFileLinks('[报告](D:/exports/release(2)/report.zip)'), '报告')
  assert.equal(stripLocalFileLinks('[报告](<D:/exports/release (2)/report.zip> "下载文件")'), '报告')
  assert.equal(stripLocalFileLinks('[说明](./docs/readme.md "使用说明")'), '说明')
  assert.equal(stripLocalFileLinks(String.raw`[报告\[最终\]](./report.zip)`), '报告[最终]')
  assert.equal(stripLocalFileLinks('[包 [最终版]](./report.zip)'), '包 [最终版]')
})

test('long ZIP destination is removed before summary truncation, leaving no angle or path fragments', () => {
  const longPath = 'D:/tool/deepseek/3/noti-ai-chat-demo-20261206/' + 'upstream release files/'.repeat(35) + 'noti-ai-chat-demo-20261206-final.zip'
  const input = `已打包完成。\n\n[下载完整项目 ZIP](<${longPath}>)\n\n解压后即可使用。`
  const cleaned = stripLocalFileLinks(input)
  assert.equal(cleaned, '已打包完成。\n\n下载完整项目 ZIP\n\n解压后即可使用。')
  const excerpt = cleaned.slice(-80)
  assert.doesNotMatch(excerpt, /[<>)]|D:|upstream|release files|\.zip/)
  assert.equal(stripLocalFileLinks(cleaned), cleaned)
})

test('HTTP, HTTPS, mailto and other explicit URI links are preserved byte for byte', () => {
  const input = [
    '[网站](https://example.com/download/release.zip#L12)',
    '[HTTP](http://example.com/a(b)/c?next=/home/alice/file.txt)',
    '[空格外链](<https://example.com/a%20b/report.zip>)',
    '[邮箱](mailto:alice@example.com?subject=report)',
    '[外部扩展](vscode://ms-vsliveshare.vsliveshare/join?session=abc)',
    '[FTP](ftp://example.com/releases/report.zip)',
    '[引用](#section)',
    '![远程图片](https://example.com/image.png)',
  ].join('\n')
  assert.equal(stripLocalFileLinks(input), input)
})

test('bare URLs retain slash paths, drive-looking segments, fragments and query values', () => {
  const input = 'https://example.com/home/alice/report.zip http://example.com/C:/work/report.zip?path=/tmp/a mailto:alice@example.com'
  assert.equal(stripLocalFileLinks(input), input)
  assert.equal(stripLocalFileLinks('<https://example.com/tmp/file.zip>'), '<https://example.com/tmp/file.zip>')
  const brackets = 'https://example.com/download/[release](v2)/report.zip'
  assert.equal(stripLocalFileLinks(brackets), brackets)
})

test('bare file URIs become readable basenames without angle wrappers or line fragments', () => {
  assert.equal(stripLocalFileLinks('请取 file:///D:/work/report.zip#L12。'), '请取 report.zip。')
  assert.equal(stripLocalFileLinks('请取 <file:///D:/My Project/final report.zip>。'), '请取 final report.zip。')
  assert.equal(stripLocalFileLinks('file://nas/share/report%20final.zip'), 'report final.zip')
})

test('editor and sandbox bare local URIs become basenames while extension URLs stay external', () => {
  assert.equal(stripLocalFileLinks('vscode://file/C:/work/main.mjs:12'), 'main.mjs')
  assert.equal(stripLocalFileLinks('<vscode-insiders://file/C:/My%20Project/main.mjs:12:3>'), 'main.mjs')
  assert.equal(stripLocalFileLinks('sandbox:/mnt/data/report.zip'), 'report.zip')
  const external = 'ftp://example.com/[release](v2)/report.zip vscode://ms-vsliveshare.vsliveshare/join?session=abc'
  assert.equal(stripLocalFileLinks(external), external)
  assert.equal(stripLocalFileLinks('[代码](main.mjs:12)'), '代码')
})

test('long unmatched delimiters and many paths are scanned without repeated suffix searches', () => {
  const brackets = '['.repeat(50_000)
  assert.equal(stripLocalFileLinks(brackets), brackets)
  const malformed = '[x]('.repeat(5_000)
  assert.equal(stripLocalFileLinks(malformed), malformed)
  const manyPaths = Array.from({ length: 2_000 }, (_, index) => `C:/tmp/report${index}.zip`).join(' ')
  const expected = Array.from({ length: 2_000 }, (_, index) => `report${index}.zip`).join(' ')
  assert.equal(stripLocalFileLinks(manyPaths), expected)
})

test('obvious bare Windows, UNC and POSIX paths keep only basenames', () => {
  assert.equal(stripLocalFileLinks('路径：C:/Users/Alice/report.zip，已生成。'), '路径：report.zip，已生成。')
  assert.equal(stripLocalFileLinks('D:/My Project/output/report.zip 已生成'), 'report.zip 已生成')
  assert.equal(stripLocalFileLinks(unc), 'report.docx')
  assert.equal(stripLocalFileLinks('/home/alice/report.zip:12'), 'report.zip')
  assert.equal(stripLocalFileLinks('读取 /etc/hosts 后继续。'), '读取 hosts 后继续。')
  assert.equal(stripLocalFileLinks('"C:/My Project/my file.zip"'), '"my file.zip"')
})

test('multiple links and paths preserve surrounding prose, spaces and newlines', () => {
  const input = '一：[压缩包](<D:/My Project/release.zip>)\n二：[说明](./README.md)\n三：https://example.com/tmp/report.zip\n四：/home/alice/result.json'
  assert.equal(stripLocalFileLinks(input), '一：压缩包\n二：说明\n三：https://example.com/tmp/report.zip\n四：result.json')
  assert.equal(stripLocalFileLinks('C:/tmp/a.zip D:/tmp/b.zip'), 'a.zip b.zip')
})

test('plain Chinese, empty strings, slash commands and ordinary punctuation stay unchanged', () => {
  for (const text of ['', '普通中文内容，不包含链接。', '  第一行\n\n第二行  ', '回复 /stop 取消；输入 /help 查看帮助。', '不是链接 [普通文字] (括号)', '版本 v1.2.3 与 A/B/C']) {
    assert.equal(stripLocalFileLinks(text), text)
  }
})

test('repeat calls are deterministic and already-clean text is idempotent', () => {
  const input = '[压缩包](<D:/My Project/release.zip>) 与 file:///tmp/readme.md，以及 https://example.com/tmp/report.zip'
  const expected = '压缩包 与 readme.md，以及 https://example.com/tmp/report.zip'
  assert.equal(stripLocalFileLinks(input), expected)
  assert.equal(stripLocalFileLinks(expected), expected)
  assert.equal(stripLocalFileLinks(input), expected)
})
