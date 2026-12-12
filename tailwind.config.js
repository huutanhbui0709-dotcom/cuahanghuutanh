/** @type {import('tailwindcss').Config} */
module.exports = {
  darkMode: 'class',
  content: [
    './public/index.html',
    './private/admin.html',
    './public/js/**/*.js',
  ],
  safelist: [
    'bg-indigo-50',
    'dark:bg-indigo-950/50',
    'text-indigo-600',
    'dark:text-indigo-400',
    'border-indigo-200',
    'dark:border-indigo-800/60',
    'bg-emerald-50',
    'dark:bg-emerald-950/50',
    'text-emerald-600',
    'dark:text-emerald-400',
    'border-emerald-200',
    'dark:border-emerald-800/60',
  ],
  theme: {
    extend: {
      screens: {
        xs: '480px',
        xxs: '360px',
      },
      fontFamily: {
        sans: ['"Plus Jakarta Sans"', 'sans-serif'],
      },
    },
  },
  plugins: [],
};
