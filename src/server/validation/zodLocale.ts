import { z } from 'zod';

/**
 * Messages de validation Zod par défaut en français (« Trop petit… », « Entrée invalide… »).
 * Configuration globale à la copie du module zod : importé par les schémas et par `withGuard`,
 * donc appliqué dans chaque empaquetage qui valide une entrée. Idempotent.
 */
z.config(z.locales.fr());
