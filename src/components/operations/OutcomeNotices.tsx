import Link from 'next/link';
import { CheckCircle2, CircleSlash, Info, ShieldAlert, TriangleAlert, XCircle } from 'lucide-react';
import { CopyButton } from '@/components/common/CopyButton';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import type { DestinationState, OperationType, VerificationReport } from '@/server/types';
import { sourceNotice } from '@/lib/client/operationModel';
import { CheckList, CheckSummary } from './CheckList';

/** Sujet de la phrase « … s’est arrêtée » selon le type d'opération. */
const STOPPED_SUBJECT: Partial<Record<OperationType, string>> = {
  migration: 'La migration s’est arrêtée',
  restore: 'La restauration s’est arrêtée',
  backup: 'La sauvegarde s’est arrêtée',
  compare: 'La comparaison s’est arrêtée',
  import: 'L’import s’est arrêté',
};

/** Commande mongosh à copier pour supprimer MANUELLEMENT une destination partielle. */
export function dropCommand(db: string): string {
  return `db.getSiblingDB(${JSON.stringify(db)}).dropDatabase()`;
}

/**
 * État de la destination, expliqué. En cas d'état partiel : marche à suivre manuelle,
 * l'application ne supprimant jamais rien.
 */
export function DestinationNotice({
  state,
  type,
  destDb,
  destConnectionId,
  detail,
}: {
  state: DestinationState;
  type: OperationType;
  destDb: string | undefined;
  destConnectionId: string | undefined;
  detail?: string;
}) {
  if (state === 'not_applicable') return null;
  const explorerHref =
    destConnectionId && destDb
      ? `/explorer?connection=${encodeURIComponent(destConnectionId)}&db=${encodeURIComponent(destDb)}`
      : '/explorer';

  if (state === 'partial') {
    return (
      <Alert variant="warning" data-testid="destination-partial">
        <ShieldAlert />
        <AlertTitle>Destination partielle&nbsp;: {destDb ?? 'base inconnue'}</AlertTitle>
        <AlertDescription>
          <p>
            {STOPPED_SUBJECT[type] ?? 'L’opération s’est arrêtée'} après avoir commencé à écrire dans la destination. Des
            collections ou des documents peuvent manquer. <strong className="text-foreground">DataBridge ne supprime jamais rien</strong>&nbsp;:
            la destination a été laissée en l’état.
          </p>
          {detail && <p className="text-foreground/80">{detail}</p>}
          <ol className="mt-1 w-full min-w-0 list-decimal space-y-1 pl-5">
            <li>
              Examiner la destination dans l’
              <Link href={explorerHref} className="text-primary underline-offset-4 hover:underline">
                Explorateur
              </Link>
              .
            </li>
            <li>
              Si elle ne contient que cette copie incomplète, la supprimer soi-même, par exemple avec mongosh, après avoir
              revérifié le serveur et le nom de la base&nbsp;:
              <span className="mt-1 flex max-w-full min-w-0 items-center gap-1 rounded-md border bg-muted/40 py-0.5 pr-0.5 pl-2 font-mono text-xs text-foreground">
                <span className="min-w-0 flex-1 truncate">{destDb ? dropCommand(destDb) : '—'}</span>
                {destDb && <CopyButton value={dropCommand(destDb)} label="Copier la commande" />}
              </span>
            </li>
            <li>Lancer une nouvelle simulation, puis recommencer dans la base vide (ou choisir un nouveau nom).</li>
          </ol>
        </AlertDescription>
      </Alert>
    );
  }

  if (state === 'complete') {
    return (
      <Alert variant="success">
        <CheckCircle2 />
        <AlertTitle>Destination complète</AlertTitle>
        <AlertDescription>
          <p>
            Toutes les collections sélectionnées ont été écrites dans <span className="font-mono text-foreground">{destDb}</span>.
            Voir la vérification ci-dessous pour ce qui a réellement été contrôlé.
          </p>
        </AlertDescription>
      </Alert>
    );
  }

  return (
    <Alert>
      <Info />
      <AlertTitle>Destination intacte</AlertTitle>
      <AlertDescription>
        <p>Rien n’a été écrit dans {destDb ? <span className="font-mono text-foreground">{destDb}</span> : 'la destination'}.</p>
      </AlertDescription>
    </Alert>
  );
}

/** Rapport de vérification : réussi / échoué / non effectué, contrôles réels et état de la source. */
export function VerificationReportView({ report, actions }: { report: VerificationReport; actions?: React.ReactNode }) {
  const head =
    report.result === 'passed'
      ? { icon: CheckCircle2, title: 'Vérification réussie', className: 'text-success', text: 'Tous les contrôles de vérification ont réussi.' }
      : report.result === 'failed'
        ? { icon: XCircle, title: 'Vérification échouée', className: 'text-destructive', text: 'Au moins un contrôle a relevé une différence. Examiner les contrôles échoués ci-dessous.' }
        : { icon: CircleSlash, title: 'Vérification non effectuée', className: 'text-muted-foreground', text: 'L’opération ne s’est pas terminée : la copie n’a donc pas été vérifiée.' };
  const Icon = head.icon;
  const src = sourceNotice(report);
  return (
    <section className="space-y-3" aria-labelledby="verification-title" data-testid="verification-report" data-result={report.result}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-2.5">
          <Icon className={`mt-0.5 size-5 shrink-0 ${head.className}`} aria-hidden />
          <div>
            <h2 id="verification-title" className="text-sm font-semibold">
              {head.title}
            </h2>
            <p className="text-sm text-muted-foreground">{head.text}</p>
            <CheckSummary checks={report.checks} className="mt-1" />
          </div>
        </div>
        {actions}
      </div>
      {src.kind === 'alert' && (
        <Alert variant={report.sourceUnchanged === 'changed' ? 'warning' : 'default'} data-testid="source-notice">
          <TriangleAlert />
          <AlertTitle>{src.title}</AlertTitle>
          <AlertDescription>
            <p>{src.text}</p>
          </AlertDescription>
        </Alert>
      )}
      {src.kind === 'note' && (
        <p className="flex items-center gap-1.5 text-sm text-muted-foreground" data-testid="source-notice">
          <Info className="size-4" aria-hidden /> {src.title}&nbsp;: {src.text}
        </p>
      )}
      {src.kind === 'ok' && (
        <p className="flex items-center gap-1.5 text-sm text-success">
          <CheckCircle2 className="size-4" aria-hidden /> {src.title}&nbsp;: {src.text.toLowerCase()}
        </p>
      )}
      <CheckList checks={report.checks} sort />
    </section>
  );
}

/** Avertissement publié pendant l'opération (codes connus expliqués, autres affichés tels quels). */
export function OperationWarning({ code, message }: { code: string; message: string }) {
  if (code === 'SOURCE_WRITES_DETECTED') {
    return (
      <Alert variant="warning" data-warning={code}>
        <TriangleAlert />
        <AlertTitle>Écritures détectées sur la source</AlertTitle>
        <AlertDescription>
          <p>{message}</p>
          <p>
            Recommandation&nbsp;: prévoir une fenêtre de maintenance, arrêter les applications qui écrivent dans la source, puis
            relancer la migration pour obtenir une copie cohérente.
          </p>
        </AlertDescription>
      </Alert>
    );
  }
  if (code === 'PARTIAL_DESTINATION') return null; // expliqué par DestinationNotice
  return (
    <Alert variant="warning" data-warning={code}>
      <TriangleAlert />
      <AlertTitle className="font-mono text-xs">{code}</AlertTitle>
      <AlertDescription>
        <p>{message}</p>
      </AlertDescription>
    </Alert>
  );
}

export function BackToButton({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <Button asChild variant="outline" size="sm">
      <Link href={href}>{children}</Link>
    </Button>
  );
}
