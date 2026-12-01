import { REST_LIMIT, type agentBatch } from "@whiteboard/shared";
import { WhiteboardClient, WhiteboardHttpError } from "@whiteboard/shared/client";
import type { z } from "zod";
import { type Conversion, stableId } from "./convert";
import { hash } from "./parser";

async function reuseOrCreate<T>(find: () => Promise<T | undefined>, create: () => Promise<T>) {
  const prior = await find();
  if (prior) return prior;
  try {
    return await create();
  } catch (error) {
    if (error instanceof WhiteboardHttpError && error.status === 409) {
      const concurrent = await find();
      if (concurrent) return concurrent;
    }
    throw error;
  }
}

export async function importDocuments(
  conversions: Conversion[],
  options: { dryRun?: boolean; client?: WhiteboardClient } = {},
) {
  const dryRun = options.dryRun ?? false;
  const project = conversions[0]?.project;
  if (!project || conversions.some((conversion) => conversion.project.slug !== project.slug)) {
    throw new Error("Provide one or more conversions for the same project");
  }
  const sources = conversions.flatMap(({ boards }) => boards);
  if (new Set(sources.map(({ slug }) => slug)).size !== sources.length) {
    throw new Error("Duplicate source board slug");
  }

  const assets = new Map(conversions.flatMap(({ assets }) => [...assets]));
  const batches = sources.map(({ slug, elements }) => {
    const operations = elements.map((element) => ({
      type: "raw" as const,
      id: element.id,
      expectedVersion: 0,
      element,
    }));
    const batch: z.input<typeof agentBatch> = {
      idempotencyKey: stableId("import", slug, hash(JSON.stringify(operations))),
      operations,
    };
    const requestBytes = operations.length ? Buffer.byteLength(JSON.stringify(batch)) : 0;
    return { batch, requestBytes };
  });
  const oversized = batches.flatMap(({ requestBytes }, i) =>
    requestBytes > REST_LIMIT
      ? [{ boardSlug: sources[i]?.slug, requestBytes, limit: REST_LIMIT }]
      : [],
  );

  const report = {
    dryRun,
    project: { ...project, targetId: null as string | null },
    boards: sources.map(({ elements, ...board }, i) => ({
      ...board,
      elementCount: elements.length,
      requestBytes: batches[i]?.requestBytes ?? 0,
      targetId: null as string | null,
      revision: null as number | null,
      replayed: null as boolean | null,
    })),
    assets: {
      records: conversions.reduce((total, { report }) => total + report.assetRecords, 0),
      resolvedRecords: conversions.reduce(
        (total, { report }) => total + report.resolvedAssetRecords,
        0,
      ),
      uniqueReferenced: assets.size,
      bytes: [...assets.values()].reduce((total, { size }) => total + size, 0),
      uploads: 0,
    },
    elementValidation: {
      passed: conversions.reduce((total, { report }) => total + report.elementValidation.passed, 0),
      failed: conversions.reduce((total, { report }) => total + report.elementValidation.failed, 0),
    },
    issues: conversions.flatMap(({ report }) => report.issues),
    oversized,
  };

  if (dryRun) return report;
  if (oversized.length) {
    throw new Error(`Board exceeds the atomic HTTP request limit: ${JSON.stringify(oversized)}`);
  }

  const client = options.client ?? new WhiteboardClient();
  for (const asset of assets.values()) {
    // The client takes bytes. Load, verify and send one asset at a time.
    const bytes = await asset.read();
    if (!bytes || bytes.length !== asset.size || hash(bytes) !== asset.hash) {
      throw new Error(`Asset changed after conversion: ${asset.hash}`);
    }
    const uploaded = await client.uploadAsset(bytes);
    if (uploaded.sha256 !== asset.hash)
      throw new Error(`Unexpected uploaded asset hash: ${uploaded.sha256}`);
    report.assets.uploads++;
  }

  const targetProject = await reuseOrCreate(
    async () =>
      (await client.listProjects()).find(
        ({ slug, parentId }) => slug === project.slug && parentId === null,
      ),
    () => client.createProject({ name: project.name, slug: project.slug }),
  );
  report.project.targetId = targetProject.id;
  for (const [i, board] of report.boards.entries()) {
    const target = await reuseOrCreate(
      async () =>
        (await client.listBoards({ projectId: targetProject.id, includeArchived: true })).find(
          ({ slug }) => slug === board.slug,
        ),
      () => client.createBoard({ name: board.name, slug: board.slug, projectId: targetProject.id }),
    );
    board.targetId = target.id;
    board.revision = target.revision;
    const batch = batches[i]?.batch;
    if (batch?.operations.length) {
      const result = await client.applyBoardOperations(target.id, batch);
      board.revision = result.revision;
      board.replayed = result.replayed ?? false;
    }
  }
  return report;
}
