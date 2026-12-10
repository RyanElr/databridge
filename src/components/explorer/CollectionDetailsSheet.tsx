'use client';

import { JsonBlock } from '@/components/common/JsonBlock';
import { KeyValue, KeyValueList } from '@/components/common/KeyValue';
import { Badge } from '@/components/ui/badge';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { formatBytes, formatNumber } from '@/lib/client/format';
import { collectionTypeLabel } from '@/lib/client/operationModel';
import type { CollectionSummary } from '@/server/types';
import { IndexList } from './IndexList';

export function CollectionDetailsSheet({
  db,
  collection,
  onOpenChange,
}: {
  db: string;
  collection: CollectionSummary | null;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Sheet open={collection !== null} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="gap-0">
        {collection && (
          <>
            <SheetHeader className="border-b pb-4">
              <SheetTitle className="flex items-center gap-2 pr-8 font-mono text-sm break-all">{collection.name}</SheetTitle>
              <SheetDescription className="font-mono text-xs">
                {db}.{collection.name}
              </SheetDescription>
            </SheetHeader>
            <ScrollArea className="min-h-0 flex-1">
              <div className="space-y-6 p-5">
                <KeyValueList>
                  <KeyValue label="Type">
                    <Badge variant="secondary">{collectionTypeLabel(collection.type)}</Badge>
                  </KeyValue>
                  <KeyValue label="Documents">{formatNumber(collection.count)}</KeyValue>
                  <KeyValue label="Taille des données">{formatBytes(collection.dataSize)}</KeyValue>
                  <KeyValue label="Taille de stockage">{formatBytes(collection.storageSize)}</KeyValue>
                  <KeyValue label="Taille des index">{formatBytes(collection.totalIndexSize)}</KeyValue>
                </KeyValueList>
                <Tabs defaultValue="indexes">
                  <TabsList>
                    <TabsTrigger value="indexes">Index ({collection.indexes.length})</TabsTrigger>
                    <TabsTrigger value="options">Options</TabsTrigger>
                    <TabsTrigger value="validator">Validateur</TabsTrigger>
                  </TabsList>
                  <TabsContent value="indexes">
                    <IndexList indexes={collection.indexes} />
                  </TabsContent>
                  <TabsContent value="options">
                    {Object.keys(collection.options).length > 0 ? (
                      <JsonBlock value={collection.options} />
                    ) : (
                      <p className="text-sm text-muted-foreground">Options par défaut.</p>
                    )}
                  </TabsContent>
                  <TabsContent value="validator">
                    {collection.validator ? (
                      <JsonBlock value={collection.validator} />
                    ) : (
                      <p className="text-sm text-muted-foreground">Aucun validateur.</p>
                    )}
                  </TabsContent>
                </Tabs>
              </div>
            </ScrollArea>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
