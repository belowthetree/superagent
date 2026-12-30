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
    backgroundColor: '#1b1c22',
  },
  plugins: {
    App: {},
  },
}

export default config
