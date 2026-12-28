import type { TranslationWorkflowStatus } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { translationMetadataSchema } from "@/lib/translation-metadata";
import { updateProjectTranslationMetadata } from "@/lib/translation-metadata-workflow";

import { blockPatchSchema, updateTranslationBlock } from "@/lib/translation-block";
import { editionPatchSchema, updateEdition } from "@/lib/translation-edition";
import { db } from "@/lib/db";
import {
  canAccessProject,
  canManageProject,
  getAuthenticatedUserId,
  getProjectAccess,
} from "@/lib/project-access";
import {
  deleteProjectTranslation,
  MAX_TRANSLATION_CONTENT_LENGTH,
  TranslationWorkflowError,
  updateProjectTranslationContent,
  updateProjectTranslationWorkflow,
} from "@/lib/translation-workflow";

const statusMap = {
  machine: "MACHINE",
  assigned: "ASSIGNED",
  in_review: "IN_REVIEW",
  approved: "APPROVED",
} as const satisfies Record<string, TranslationWorkflowStatus>;

const workflowPatchSchema = z
  .object({
    status: z.enum(["machine", "assigned", "in_review", "approved"]).optional(),
    assignedToId: z.string().trim().min(1).nullable().optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.status !== undefined ||
      Object.prototype.hasOwnProperty.call(value, "assignedToId"),
    { message: "A status or assignment change is required." },
  );

const contentPatchSchema = z
  .object({
    translatedText: z
      .string()
      .max(MAX_TRANSLATION_CONTENT_LENGTH)
      .refine(
        (value) => value.trim().length > 0,
        "Translation text is required.",
      ),
    expectedUpdatedAt: z.string().datetime({ offset: true }),
    reversible: z.object({
      originalHash: z.string().regex(/^[a-f0-9]{32}$/),
      paths: z.array(z.string().min(1).max(2048)).min(1).max(100),
    }).strict().optional(),
    undoRevisionId: z.string().regex(/^correct1_[a-f0-9]{64}$/).optional(),
  })
  .strict()
  .refine(value => !(value.reversible && value.undoRevisionId));

const metadataPatchSchema = z
  .object({
    metadata: translationMetadataSchema,
    expectedVersion: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
const patchSchema = z.union([
  contentPatchSchema,
  blockPatchSchema,
  editionPatchSchema,
  workflowPatchSchema,
  metadataPatchSchema,
]);
const deleteSchema = z
  .object({
    expectedUpdatedAt: z.string().datetime({ offset: true }),
  })
  .strict();

function errorResponse(error: unknown) {
  if (!(error instanceof TranslationWorkflowError)) {
    console.error("[translation-workflow] update failed:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }

  const status =
    error.code === "FORBIDDEN"
      ? 403
      : error.code === "NOT_FOUND"
        ? 404
        : error.code === "INVALID_TRANSITION" || error.code === "STALE_UPDATE"
          ? 409
          : 400;
  return NextResponse.json(
    { error: error.message, code: error.code },
    { status },
  );
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ projektId: string; translationId: string }> },
) {
  const userId = await getAuthenticatedUserId();
  const { projektId, translationId } = await params;
  if (!userId) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  }

  const access = await getProjectAccess(userId, projektId);
  if (!access || !canAccessProject(access)) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }

  const parsed = patchSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Invalid workflow update" },
      { status: 400 },
    );
  }

  const membership = await db.projectMember.findFirst({
    where: { projectId: projektId, userId },
    select: { id: true },
  });

  try {
    const actor = {
      canManage: canManageProject(access),
      projectMemberId: membership?.id ?? null,
      langCode: access.langCode ?? null,
    };
    if ("block" in parsed.data) {
      const changes = await updateTranslationBlock(projektId, translationId, userId, parsed.data);
      return NextResponse.json({ changes });
    }
    if ("edition" in parsed.data) {
      return NextResponse.json({ edition: await updateEdition(projektId, translationId, userId, parsed.data.edition) });
    }
    if ("metadata" in parsed.data) {
      const metadata = await updateProjectTranslationMetadata({
        projectId: projektId,
        translationId,
        actor,
        actorUserId: userId,
        metadata: parsed.data.metadata,
        expectedVersion: parsed.data.expectedVersion,
      });
      return NextResponse.json({ metadata });
    }
    const translation =
      "translatedText" in parsed.data
        ? await updateProjectTranslationContent({
            projectId: projektId,
            translationId,
            actor,
            translatedText: parsed.data.translatedText,
            reversible: parsed.data.reversible,
            undoRevisionId: parsed.data.undoRevisionId,
            actorUserId: userId,
            expectedUpdatedAt: new Date(parsed.data.expectedUpdatedAt),
          })
        : await updateProjectTranslationWorkflow({
            projectId: projektId,
            translationId,
            actor,
            actorUserId: userId,
            patch: {
              status: parsed.data.status
                ? statusMap[parsed.data.status]
                : undefined,
              ...(Object.prototype.hasOwnProperty.call(
                parsed.data,
                "assignedToId",
              )
                ? { assignedToId: parsed.data.assignedToId }
                : {}),
            },
          });

    const { workflowStatus, ...item } = translation;
    return NextResponse.json({
      translation: { ...item, status: workflowStatus.toLowerCase() },
    });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ projektId: string; translationId: string }> },
) {
  const userId = await getAuthenticatedUserId();
  const { projektId, translationId } = await params;
  if (!userId) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  }

  const access = await getProjectAccess(userId, projektId);
  if (!access || !canAccessProject(access)) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }
  const parsed = deleteSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Invalid delete request" },
      { status: 400 },
    );
  }
  const membership = await db.projectMember.findFirst({
    where: { projectId: projektId, userId },
    select: { id: true },
  });

  try {
    await deleteProjectTranslation({
      projectId: projektId,
      translationId,
      actorUserId: userId,
      actor: {
        canManage: canManageProject(access),
        projectMemberId: membership?.id ?? null,
        langCode: access.langCode ?? null,
      },
      expectedUpdatedAt: new Date(parsed.data.expectedUpdatedAt),
    });
    return new NextResponse(null, { status: 204 });
  } catch (error) {
    return errorResponse(error);
  }
}
