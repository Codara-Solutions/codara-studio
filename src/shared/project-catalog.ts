export interface TeamProject {
  name: string;
  folder: string;
  documents?: string;
  provider?: string;
  scope?: string;
  repository?: string;
  create?: boolean;
}

export interface ProjectDocuments {
  documents: string;
  shortcut?: string;
  available: boolean;
}

export interface ProjectCatalog {
  projects: TeamProject[];
  error?: string;
}

export type ProjectAction = "open" | "create" | "clone";
export type ProjectResult = { error: string } | { project: TeamProject; action: ProjectAction };
