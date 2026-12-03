import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// base './': every asset and data URL in the build is relative, so the build works served from any
// path (a site root, a subdirectory, a plain local file server).
export default defineConfig({ plugins: [react()], base: './' })
