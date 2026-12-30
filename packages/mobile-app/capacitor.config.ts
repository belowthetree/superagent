import type { CapacitorConfig } from '@capacitor/cli'

const config: CapacitorConfig = {
  appId: 'com.superagent.mobile',
  appName: 'superagent',
  webDir: 'dist',
  server: {
    androidScheme: 'https',
    hostname: 'localhost',
  },
  android: {
    allowMixedContent: true,
    // 原生窗口底色：与 flat-light 预设的 `--desk-bg-sunken` 保持一致，
    // 避免 WebView 首帧前出现与主题不符的闪色（深色由 `src/theme.ts` 在首帧同步注入）。
    backgroundColor: '#f6f7f9',
  },
  plugins: {
    App: {},
  },
}

export default config
