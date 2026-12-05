"use client";

import { useParams } from "next/navigation";
import { Workspace } from "@/components/workspace";

export default function OwnerWorkspaceView() {
  const { id } = useParams<{ id: string }>();
  return <Workspace techId={id} mode="owner" />;
}
