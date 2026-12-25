import { defineConfig } from "tsdown";
import { build } from "./targets.config.ts";

export default defineConfig([build("chrome"), build("edge")]);
