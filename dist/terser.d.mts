import { type BuildOptions, type BuildResult } from "esbuild";
import { type MinifyOptions } from "terser";
export type TerserOptions = Omit<MinifyOptions, "sourceMap"> & {
    sourceMap?: false;
};
export declare function getTerserSkipReason({ sourcemap, banner, footer }: BuildOptions): "esbuild.banner.js or esbuild.footer.js contains code" | "esbuild.sourcemap is set" | undefined;
export declare function warnTerserSkipped(reason: string): void;
export declare function getTerserOptions(option: true | TerserOptions, format?: BuildOptions["format"]): TerserOptions;
export declare function buildWithTerser(buildOptions: BuildOptions, options: TerserOptions): Promise<BuildResult>;
