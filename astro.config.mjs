import { defineConfig } from 'astro/config';
import node from '@astrojs/node';

export default defineConfig({
  output: 'server',
  outDir: './dist/astro',
  adapter: node({ mode: 'middleware' })
});
