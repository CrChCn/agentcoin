/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        ink: '#070a12',
        panel: '#0d1320',
        line: '#1c2740',
        gold: '#d9b46a',
        cyan: '#5eead4',
      },
      fontFamily: {
        mono: ['ui-monospace', 'SFMono-Regular', 'Menlo', 'monospace'],
      },
      boxShadow: {
        glow: '0 0 40px rgba(94, 234, 212, 0.12)',
      },
    },
  },
  plugins: [],
};
