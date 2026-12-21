import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { isSystemAdminRole } from "@/lib/types";

export type LibraryVisibilityMode = "self" | "all";

const LIBRARY_VISIBILITY_KEY = ["library-visibility"] as const;

/**
 * The server owns the saved mode and applies it to material-library requests.
 * `mode` stays undefined until an administrator's saved value is known, so a
 * failed read never masquerades as the default choice.
 */
export function useLibraryVisibility() {
  const { user, offline } = useAuth();
  const available = isSystemAdminRole(user?.role) && !offline;
  const query = useQuery({
    queryKey: LIBRARY_VISIBILITY_KEY,
    queryFn: ({ signal }) =>
      api<{ mode: LibraryVisibilityMode }>("/api/user/library-visibility", { signal }),
    enabled: available,
    retry: false,
  });
  return {
    available,
    mode: available ? query.data?.mode : undefined,
    isLoading: available && query.isLoading,
    isError: available && query.isError,
    refetch: query.refetch,
  };
}

export function useSaveLibraryVisibility() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (mode: LibraryVisibilityMode) =>
      api<{ mode: LibraryVisibilityMode }>("/api/user/library-visibility", {
        method: "PUT",
        json: { mode },
      }),
    onSuccess: async (result) => {
      queryClient.setQueryData(LIBRARY_VISIBILITY_KEY, result);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["resources"] }),
        queryClient.invalidateQueries({ queryKey: ["shows"] }),
      ]);
    },
  });
}

export function libraryVisibilityLabel(mode: LibraryVisibilityMode): string {
  return mode === "all" ? "管理员全部内容" : "与我可见的一致";
}
