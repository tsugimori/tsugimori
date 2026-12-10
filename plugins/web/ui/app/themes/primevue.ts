import { definePreset } from '@primeuix/themes';
import Aura from '@primeuix/themes/aura';

/** Sakura: the console's theme, from the approved #60 design tokens. */
const primary = {
  50: '#fff5f8',
  100: '#ffe4ed',
  200: '#ffc9da',
  300: '#ffa6c1',
  400: '#f0749a',
  500: '#e04b7e',
  600: '#d42a68',
  700: '#b01f55',
  800: '#8c1944',
  900: '#6b1435',
  950: '#3f0a1f',
};

const surface = {
  0: '#ffffff',
  50: '#fbf9f9',
  100: '#f5f2f2',
  200: '#e9e4e5',
  300: '#d8d0d2',
  400: '#a99fa2',
  500: '#7a6f73',
  600: '#5c5256',
  700: '#453c40',
  800: '#2b2427',
  900: '#1c1719',
  950: '#110d0f',
};

export default {
  preset: definePreset(Aura, {
    primitive: {
      borderRadius: {
        none: '0',
        xs: '2px',
        sm: '4px',
        md: '6px',
        lg: '8px',
        xl: '12px',
      },
    },
    semantic: {
      primary,
      colorScheme: {
        light: {
          surface,
          primary: {
            color: '{primary.600}',
            contrastColor: '#ffffff',
            hoverColor: '{primary.700}',
            activeColor: '{primary.800}',
          },
          highlight: {
            background: '{primary.50}',
            focusBackground: '{primary.100}',
            color: '{primary.700}',
            focusColor: '{primary.800}',
          },
          text: {
            color: '{surface.800}',
            hoverColor: '{surface.900}',
            mutedColor: '#71666a',
            hoverMutedColor: '{surface.700}',
          },
          content: {
            background: '{surface.0}',
            hoverBackground: '{surface.100}',
            borderColor: '{surface.200}',
          },
        },
        dark: {
          surface,
          primary: {
            color: '{primary.300}',
            contrastColor: '{surface.900}',
            hoverColor: '{primary.200}',
            activeColor: '{primary.100}',
          },
          highlight: {
            background: 'rgba(255, 166, 193, 0.14)',
            focusBackground: 'rgba(255, 166, 193, 0.24)',
            color: '{primary.200}',
            focusColor: '{primary.100}',
          },
          text: {
            color: '{surface.50}',
            hoverColor: '{surface.0}',
            mutedColor: '{surface.400}',
            hoverMutedColor: '{surface.300}',
          },
          content: {
            background: '{surface.900}',
            hoverBackground: '{surface.800}',
            borderColor: '#3a3236',
          },
        },
      },
    },
  }),
  options: {
    prefix: 'p',
    darkModeSelector: '.dark',
    cssLayer: {
      name: 'primevue',
      order: 'theme, base, primevue, components, utilities',
    },
  },
};
