"use client";

import { useParams } from "next/navigation";
import { Workspace } from "@/components/workspace";

export default function TechnicianWorkspaceView() {
  const { id } = useParams<{ id: string }>();
  return <Workspace techId={id} mode="technician" />;
}
