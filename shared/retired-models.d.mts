export interface ModelRetirement {
  provider: string;
  model: string;
  replacement: string;
  date: string;
  retired: boolean;
}

export function modelRetirement(profile: { baseUrl?: string; model?: string } | null | undefined): ModelRetirement | null;
