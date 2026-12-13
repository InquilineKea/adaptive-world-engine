import { defineConfig } from 'vite';

// relative asset paths so the same build works at a domain root (Devin App)
// and under a sub-path (GitHub Pages project site)
export default defineConfig({ base: './' });
