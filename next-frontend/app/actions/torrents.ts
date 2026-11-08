"use server";

import { db, fileDownloads, workers } from "../db";
import { eq, desc, and } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { getWorkspaceId } from "../lib/getWorkspaceId";
import { normalizeOutputFormat } from "../lib/outputFormat";

const ONLINE_THRESHOLD_MS = 20_000;
const ACTIVE_STATUSES = new Set(["downloading", "uploading", "converting"]);

async function resolveWorkerForTorrent(location: string, workspaceId: string): Promise<string | null> {
  if (location === "all-workers") {
    const allWorkers = await db
      .select()
      .from(workers)
      .where(eq(workers.workspaceId, workspaceId));

    const now = Date.now();
    const online = allWorkers.filter((w) =>
      w.lastHeartbeat
        ? now - new Date(w.lastHeartbeat).getTime() < ONLINE_THRESHOLD_MS
        : false
    );
    return online.length > 0 ? online[0].id : null;
  }
  if (location.startsWith("worker-")) {
    return location.replace("worker-", "");
  }
  return null;
}

/**
 * Atomically claim a pending torrent download.
 * See claimDownload in downloads.ts for full explanation.
 */
export async function claimTorrentDownload(
  id: string
): Promise<{ success: boolean; data?: typeof fileDownloads.$inferSelect }> {
  try {
    const workspaceId = await getWorkspaceId();
    if (!workspaceId) return { success: false };

    const [claimed] = await db
      .update(fileDownloads)
      .set({ status: "downloading", updatedAt: new Date() })
      .where(
        and(
          eq(fileDownloads.id, id),
          eq(fileDownloads.workspaceId, workspaceId),
          eq(fileDownloads.status, "pending")
        )
      )
      .returning();

    if (!claimed) return { success: false };
    return { success: true, data: claimed };
  } catch {
    return { success: false };
  }
}

export async function createTorrentDownload(
  magnetLink: string,
  location: string,
  fileIndices: number[],
  meta: { fileName: string; fileSize: number; fileType: string },
  outputFormat?: string | null,
) {
  try {
    const workspaceId = await getWorkspaceId();
    if (!workspaceId) return { success: false, message: "Unauthorized" };
    const workerId = await resolveWorkerForTorrent(location, workspaceId);

    const format = normalizeOutputFormat(outputFormat);
    if (format) {
      if (!location.startsWith("worker-") || !workerId) {
        return {
          success: false,
          message: "Choose a specific MEGA worker to convert video.",
        };
      }
      const [worker] = await db
        .select()
        .from(workers)
        .where(and(eq(workers.id, workerId), eq(workers.workspaceId, workspaceId)))
        .limit(1);
      if (!worker || worker.downloadLocation !== "mega") {
        return {
          success: false,
          message: "Video conversion is only available on MEGA workers.",
        };
      }
    }

    const [record] = await db.insert(fileDownloads).values({
      workspaceId: workspaceId ?? undefined,
      sourceUrl: magnetLink,
      location,
      workerId,
      fileName: meta.fileName,
      fileSize: meta.fileSize,
      fileType: meta.fileType,
      status: "pending",
      downloadType: "torrent",
      selectedFileIndices: fileIndices.length > 0 ? JSON.stringify(fileIndices) : null,
      ...(format && { outputFormat: format }),
    }).returning();

    revalidatePath("/torrents");
    return { success: true, data: record };
  } catch (error) {
    console.error("Failed to create torrent download:", error);
    return { success: false, message: "Failed to create torrent download" };
  }
}

export interface TorrentDeltaSyncResult {
  data: (typeof fileDownloads.$inferSelect)[];
  syncedAt: string;
}

export async function getTorrentDownloads(
  since?: string
): Promise<TorrentDeltaSyncResult> {
  try {
    const workspaceId = await getWorkspaceId();
    if (!workspaceId) return { data: [], syncedAt: new Date().toISOString() };

    const syncedAt = new Date().toISOString();

    const conditions: ReturnType<typeof eq>[] = [
      eq(fileDownloads.downloadType, "torrent"),
      eq(fileDownloads.workspaceId, workspaceId),
    ];

    if (since) {
      const { gte } = await import("drizzle-orm");
      conditions.push(gte(fileDownloads.updatedAt, new Date(since)));
    }

    const downloads = await db
      .select()
      .from(fileDownloads)
      .where(and(...conditions))
      .orderBy(desc(fileDownloads.createdAt));

    return { data: downloads, syncedAt };
  } catch (error) {
    console.error("Failed to fetch torrent downloads:", error);
    return { data: [], syncedAt: new Date().toISOString() };
  }
}

export async function deleteTorrentDownload(id: string) {
  try {
    const workspaceId = await getWorkspaceId();
    if (!workspaceId) return { success: false, message: "Unauthorized" };

    const [download] = await db
      .select()
      .from(fileDownloads)
      .where(and(eq(fileDownloads.id, id), eq(fileDownloads.workspaceId, workspaceId)))
      .limit(1);

    if (!download) {
      return { success: false, message: "Download not found" };
    }

    if (ACTIVE_STATUSES.has(download.status ?? "")) {
      return { success: false, message: "Cannot delete a download in progress" };
    }

    await db.delete(fileDownloads).where(eq(fileDownloads.id, id));

    revalidatePath("/torrents");
    return { success: true };
  } catch (error) {
    console.error("Failed to delete torrent download:", error);
    return { success: false, message: "Failed to delete torrent download" };
  }
}

export async function updateTorrentDownload(
  id: string,
  data: {
    sourceUrl?: string;
    fileName?: string;
    location?: "server" | "cloud" | "mega";
    status?: string;
    errorMessage?: string;
  }
) {
  try {
    const workspaceId = await getWorkspaceId();
    if (!workspaceId) return { success: false, message: "Unauthorized" };

    const [download] = await db
      .select()
      .from(fileDownloads)
      .where(and(eq(fileDownloads.id, id), eq(fileDownloads.workspaceId, workspaceId)))
      .limit(1);

    if (!download) {
      return { success: false, message: "Download not found" };
    }

    // Allow marking as failed from any status
    const isFailed = data.status === "failed";
    if (!isFailed && ACTIVE_STATUSES.has(download.status ?? "") && (data.sourceUrl || data.location)) {
      return { success: false, message: "Cannot edit a download in progress" };
    }

    await db
      .update(fileDownloads)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(fileDownloads.id, id));

    revalidatePath("/torrents");
    return { success: true };
  } catch (error) {
    console.error("Failed to update torrent download:", error);
    return { success: false, message: "Failed to update torrent download" };
  }
}
