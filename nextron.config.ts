import type { Configuration } from "webpack";

export default {
  webpack: (config: Configuration, env: { isMain: boolean }) => {
    if (env.isMain) {
      config.resolve = config.resolve ?? {};
      config.resolve.extensionAlias = {
        ".js": [".ts", ".js"],
      };
    }
    return config;
  },
};
