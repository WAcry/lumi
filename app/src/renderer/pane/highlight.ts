import { createHighlighterCore } from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'
import { bundledLanguages, type BundledLanguage } from 'shiki/langs'

const themes = { light: 'github-light', dark: 'github-dark' }
const highlighter = createHighlighterCore({
  engine: createJavaScriptRegexEngine(),
  themes: [import('shiki/themes/github-light.mjs'), import('shiki/themes/github-dark.mjs')],
})
const cache = new Map<string, Promise<string>>()

export function highlight(lang: string, code: string) {
  if (!Object.hasOwn(bundledLanguages, lang)) return
  const key = lang + '\n' + code
  let result = cache.get(key)
  if (!result) {
    result = highlighter.then(async h => {
      await h.loadLanguage(bundledLanguages[lang as BundledLanguage])
      return h.codeToHtml(code, { lang, themes })
    })
    if (cache.size >= 100) cache.delete(cache.keys().next().value!)
    cache.set(key, result)
  }
  return result
}
