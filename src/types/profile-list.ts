export interface ProfileListSummary {
  id: string;
  name: string;
  description?: string | null;
  itemCount: number;
  isPublic: boolean;
  updatedAt?: string;
}
