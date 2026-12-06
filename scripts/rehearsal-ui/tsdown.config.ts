import { resolve } from 'node:path'
import configs from '../../tsdown.config.ts'

export default {
  ...configs[2],
  entry: { client: resolve('src/client/index.ts') },
  outDir: process.env.LIANGXIANG_REHEARSAL_UI_OUT || resolve('dist/rehearsal-ui'),
  plugins: [{
    name: 'private-pond-controls',
    resolveId(source: string, importer?: string) {
      if (source === './Panel.tsx' && importer?.endsWith('/src/client/Badge.tsx')) return resolve('scripts/rehearsal-ui/Panel.tsx')
    },
  }],
}
