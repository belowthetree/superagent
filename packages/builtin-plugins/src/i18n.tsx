import React, { createContext, useContext, useMemo } from 'react'
import { createTranslator, type SupportedLocale, type Translator } from '@superagent/shared'

// 默认固定 'zh-CN'，确保未包裹 I18nProvider 的既有 SSR 单测在任意系统 locale 下行为一致；
// 运行时 App 顶层会按系统语言与用户配置注入真实 locale。
const DEFAULT_TRANSLATOR: Translator = createTranslator('zh-CN')

export const I18nContext = createContext<Translator>(DEFAULT_TRANSLATOR)

export const I18nProvider: React.FC<{
  locale: SupportedLocale
  children: React.ReactNode
}> = ({ locale, children }) => {
  const translator = useMemo(() => createTranslator(locale), [locale])
  return <I18nContext.Provider value={translator}>{children}</I18nContext.Provider>
}

export function useI18n(): Translator {
  return useContext(I18nContext)
}
