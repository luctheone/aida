import {defineConfig} from 'vite';
import {fileURLToPath} from 'node:url';
export default defineConfig({
  server:{host:'127.0.0.1',port:5188,strictPort:true,proxy:{'/api':'http://127.0.0.1:8787'}},
  build:{rollupOptions:{maxParallelFileOps:8,input:{main:fileURLToPath(new URL('./index.html',import.meta.url)),
    companion:fileURLToPath(new URL('./companion.html',import.meta.url))}}}
});
