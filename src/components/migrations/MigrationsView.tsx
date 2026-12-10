'use client';

import { useState } from 'react';
import Link from 'next/link';
import { ArrowLeftRight, Plus } from 'lucide-react';
import { PageHeader } from '@/components/common/Page';
import { ToolsMissingBanner } from '@/components/common/ToolsMissingBanner';
import { OperationsTable } from '@/components/operations/OperationsTable';
import { Button } from '@/components/ui/button';

export function MigrationsView() {
  const [offset, setOffset] = useState(0);
  const newButton = (
    <Button asChild data-testid="new-migration">
      <Link href="/migrations/new">
        <Plus /> Nouvelle migration
      </Link>
    </Button>
  );
  return (
    <>
      <PageHeader
        title="Migrations"
        description="Copier une base dans une nouvelle base vide, sur le même serveur ou sur un autre. La source n’est jamais modifiée."
        actions={newButton}
      />
      <ToolsMissingBanner className="mb-6" />
      <OperationsTable
        type="migration"
        offset={offset}
        onOffsetChange={setOffset}
        empty={{
          icon: ArrowLeftRight,
          title: 'Aucune migration pour l’instant',
          description: 'En lancer une avec l’assistant : choisir une source, une nouvelle destination, lancer une simulation, puis confirmer.',
          action: newButton,
        }}
      />
    </>
  );
}
