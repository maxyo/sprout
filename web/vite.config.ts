import react from '@vitejs/plugin-react';
import {defineConfig} from 'vite';

const API_DEV_TARGET = process.env.SPROUT_DEV_API ?? 'http://127.0.0.1:3100';

export default defineConfig({
    base: '/panel/',
    plugins: [react()],
    build: {
        outDir: '../dist/panel',
        emptyOutDir: true,
        target: 'es2022',
        sourcemap: false,
    },
    server: {
        port: 3101,
        proxy: {
            '/api/panel': {target: API_DEV_TARGET, changeOrigin: true},
        },
    },
});
