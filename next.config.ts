import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // Serveur autonome (`.next/standalone/server.js`) : utilisé par `npm start` et par
  // l'application de bureau Electron (cf. ARCHITECTURE H bis). `next start` n'est plus utilisé.
  output: 'standalone',
  // Le traçage des fichiers ajoute au serveur autonome des sources dont le chemin contient
  // « backups » (motif deviné par le traceur) : sources, sorties Electron et outils locaux exclus.
  // La trace d'instrumentation échappe à cette option : scripts/standalone.mjs complète le tri.
  outputFileTracingExcludes: {
    '*': [
      'src/**/*',
      'tests/**/*',
      'docs/**/*',
      'release/**/*',
      'dist-electron/**/*',
      'build/**/*',
      '.tools/**/*',
      // sharp (libvips, LGPL) ne sert qu'à l'optimisation d'images, désactivée ci-dessous.
      'node_modules/sharp/**/*',
      'node_modules/@img/**/*',
    ],
  },
  // Aucune image optimisée (pas de `next/image`) : sharp n'est jamais chargé ni embarqué.
  images: { unoptimized: true },
  // Modules natifs ou lourds chargés par Node à l'exécution, jamais empaquetés.
  serverExternalPackages: ['mongodb', '@napi-rs/keyring'],
  // Application locale : aucun en-tête révélant le framework.
  poweredByHeader: false,
  reactStrictMode: true,
  // Pas de bloc de consignes AGENTS.md généré par `next dev`.
  agentRules: false,
  // Le serveur de développement n'accepte que les origines de bouclage.
  allowedDevOrigins: ['127.0.0.1', 'localhost', '[::1]'],
};

export default nextConfig;
