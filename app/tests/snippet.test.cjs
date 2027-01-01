const assert = require('node:assert/strict')
const { test } = require('node:test')
const { plainSnippet } = require('../src/renderer/commands/snippet.ts')
const { matches } = require('../src/renderer/commands/terms.ts')

test('snippet links keep labels and alt text even at a cut edge', () => {
  assert.equal(plainSnippet('![运费表](table.png) [Go 测试文档](https://go.dev/doc) 。'), '运费表 Go 测试文档 。')
  assert.equal(plainSnippet('[one](https://example/a(b)) and [two](relative)'), 'one and two')
  assert.equal(plainSnippet('检查 [Go 测试文档](https://go.dev…'), '检查 Go 测试文档')
  assert.equal(plainSnippet('…文档](https://go.dev) 后文'), '…文档 后文')
  assert.equal(plainSnippet('文字](…'), '文字')
  assert.equal(plainSnippet('普通 [标签]、https://go.dev/'), '普通 [标签]、https://go.dev/')
})

test('snippet strips block markers, table separators and whitespace', () => {
  const source = [
    '  ## 运费计算', '> 引用\t 内容', '> - 第一条', '* 第二条', '+ 第三条', '10. 最后',
    '---', '* * *', '___', '', '| 金额 | 运费 |', '| :--- | ---: |', '|73.51|免费|',
    'a | b', 'c|d', 'C# 和 #123',
  ].join('\r\n')
  assert.equal(plainSnippet(source), '运费计算 引用 内容 第一条 第二条 第三条 最后 金额 运费 73.51 免费 a b c d C# 和 #123')
})

test('snippet retains code, snake_case, globs and single emphasis markers', () => {
  assert.equal(plainSnippet('**粗体** __强调__ ~~删除~~ `snake_case` *.ts src/*.go *a* _b_'),
    '粗体 强调 删除 snake_case *.ts src/*.go *a* _b_')
  assert.equal(plainSnippet('| `a | b` | `n ** 2` |'), 'a | b n ** 2')
  assert.equal(plainSnippet('```ts\nconst x = a || b\n```\n~~~ python\n# comment\nprint(x)\n~~~'),
    'const x = a || b # comment print(x)')
  assert.equal(plainSnippet('例子\n```go\nfunc fee() int {…'), '例子 func fee() int {…')
})

test('snippet highlighting uses plain text offsets and ignores URL-only matches', () => {
  const text = plainSnippet('## 👋 [测试](https://go.dev)\n**运费** 和 `ShippingCalculator`')
  assert.equal(text, '👋 测试 运费 和 ShippingCalculator')
  const spans = matches(text, ['go', '运费', 'shipp'])
  assert.deepEqual(spans.map(({ start, end }) => text.slice(start, end)), ['运费', 'Shipp'])
})

test('snippet highlighting survives a message with very many matches', () => {
  assert.deepEqual(matches('春'.repeat(150_000), ['春']), [{ start: 0, end: 150_000 }])
  assert.equal(matches('春 '.repeat(150_000), ['春']).length, 150_000)
})
