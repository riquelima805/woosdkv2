import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// O @provablehq/sdk gera prova ZK no navegador com WASM multithread. Isso exige
// SharedArrayBuffer, que só existe com estes dois cabeçalhos. Precisam estar
// presentes também no servidor de produção (nginx, Vercel, Netlify...), não só no dev.
const crossOriginIsolation = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
}

export default defineConfig({
  plugins: [react()],
  server: { headers: crossOriginIsolation },
  preview: { headers: crossOriginIsolation },
  // o WASM não pode ser pré-empacotado pelo esbuild
  optimizeDeps: { exclude: ['@provablehq/wasm', '@provablehq/sdk'] },
  worker: { format: 'es' },
  build: { target: 'esnext' },
})
