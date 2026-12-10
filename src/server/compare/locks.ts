/**
 * Clé de serveur des verrous : fonction unique partagée par toutes les opérations
 * (`src/server/operations/lockKeys.ts`). Réexportée ici pour compatibilité.
 * `serverKeyFromIdentity(identité, connectionId)` est l'ancien nom de `serverLockKey`.
 */
export { serverLockKey, serverLockKey as serverKeyFromIdentity } from '../operations/lockKeys';
