import type { GlobalConfigType } from "@core/validations/config";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";
import { msg } from "@web/lib/constants";
import { queryKeys } from "@web/lib/react-query/keys";
import { rpc } from "@web/lib/rpc";
import { toast } from "sonner";

/** Fetch `config.global.yml` contents. Missing file resolves as `{}`. */
export function useGlobalConfig() {
  return useQuery({
    queryKey: queryKeys.globalConfig(),
    queryFn: async () => {
      const res = await rpc.api.config.global.get();
      if (res.error) throw res.error;
      return res.data.data.config;
    },
  });
}

/** Overwrite the whole global-config file. */
export function useSaveGlobalConfig() {
  const queryClient = useQueryClient();
  const t = useTranslations();
  return useMutation({
    mutationFn: async (config: GlobalConfigType) => {
      const res = await rpc.api.config.global.put({ config });
      if (res.error) {
        const value = res.error.value;
        throw new Error(
          value && typeof value === "object" && "message" in value
            ? String(value.message)
            : t(msg("TOAST.GLOBAL_CONFIG_SAVE_FAILED")),
        );
      }
      return res.data.data.config;
    },
    onSuccess: (config) => {
      queryClient.setQueryData(queryKeys.globalConfig(), config);
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : String(error));
    },
  });
}
