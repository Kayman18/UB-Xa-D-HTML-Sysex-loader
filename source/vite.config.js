import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

// The editor's source page lives in src/; the build writes one self-contained
// dist/index.html (styles and code inside it), which works from a web address or
// straight from the file on disk. app/index.html only forwards to that finished page.
export default defineConfig({
  root: 'src',
  base: './',
  plugins: [viteSingleFile()],
  build: { outDir: '../dist', emptyOutDir: true },
});
