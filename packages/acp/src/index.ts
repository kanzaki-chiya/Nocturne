export { createAcpConnector } from "./connector.js";
// ADR-0130：受管配方的一次性启用准备（发现 CLI、安装受管适配器）
export { createManagedPreparer, discoverClaudeCli } from "./prepare-managed.js";
export { adapterInstallDir, adapterManifest } from "./managed-install.js";
