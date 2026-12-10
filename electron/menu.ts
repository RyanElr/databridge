import { Menu, type MenuItemConstructorOptions } from 'electron';

/**
 * Menu d'application minimal (Édition indispensable pour copier / coller sous macOS).
 * Libellés en français, donnés explicitement : les libellés par défaut des rôles Electron
 * sont en anglais.
 */
export function buildMenu(opts: {
  isMac: boolean;
  devTools: boolean;
  onOpenDataFolder: () => void;
  onRelaunch: () => void;
}): Menu {
  const sep: MenuItemConstructorOptions = { type: 'separator' };
  const app: MenuItemConstructorOptions[] = [
    { role: 'about', label: 'À propos de DataBridge' },
    sep,
    { role: 'services', label: 'Services' },
    sep,
    { role: 'hide', label: 'Masquer DataBridge' },
    { role: 'hideOthers', label: 'Masquer les autres' },
    { role: 'unhide', label: 'Tout afficher' },
    sep,
    { role: 'quit', label: 'Quitter DataBridge' },
  ];
  const file: MenuItemConstructorOptions[] = [
    { label: 'Ouvrir le dossier des données', click: opts.onOpenDataFolder },
    { label: 'Relancer', click: opts.onRelaunch },
    ...(opts.isMac ? [] : [sep, { role: 'quit', label: 'Quitter' } as MenuItemConstructorOptions]),
  ];
  const edit: MenuItemConstructorOptions[] = [
    { role: 'undo', label: 'Annuler' },
    { role: 'redo', label: 'Rétablir' },
    sep,
    { role: 'cut', label: 'Couper' },
    { role: 'copy', label: 'Copier' },
    { role: 'paste', label: 'Coller' },
    ...(opts.isMac ? [{ role: 'pasteAndMatchStyle', label: 'Coller et adapter le style' } as MenuItemConstructorOptions] : []),
    { role: 'delete', label: 'Supprimer' },
    sep,
    { role: 'selectAll', label: 'Tout sélectionner' },
  ];
  const view: MenuItemConstructorOptions[] = [
    { role: 'reload', label: 'Recharger' },
    ...(opts.devTools ? [{ role: 'toggleDevTools', label: 'Outils de développement' } as MenuItemConstructorOptions] : []),
    sep,
    { role: 'resetZoom', label: 'Taille réelle' },
    { role: 'zoomIn', label: 'Zoom avant' },
    { role: 'zoomOut', label: 'Zoom arrière' },
    sep,
    { role: 'togglefullscreen', label: 'Plein écran' },
  ];
  const windowItems: MenuItemConstructorOptions[] = opts.isMac
    ? [
        { role: 'minimize', label: 'Placer dans le Dock' },
        { role: 'zoom', label: 'Réduire/agrandir' },
        sep,
        { role: 'front', label: 'Tout ramener au premier plan' },
      ]
    : [
        { role: 'minimize', label: 'Réduire' },
        { role: 'close', label: 'Fermer' },
      ];
  const template: MenuItemConstructorOptions[] = [
    ...(opts.isMac ? [{ label: 'DataBridge', submenu: app } as MenuItemConstructorOptions] : []),
    { label: 'Fichier', submenu: file },
    { label: 'Édition', submenu: edit },
    { label: opts.isMac ? 'Présentation' : 'Affichage', submenu: view },
    { label: 'Fenêtre', role: 'windowMenu', submenu: windowItems },
  ];
  return Menu.buildFromTemplate(template);
}
