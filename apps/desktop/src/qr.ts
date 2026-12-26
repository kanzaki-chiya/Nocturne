import qrcode from "qrcode-generator";

/** 将文本编码为二维码 SVG 路径（4 格留白）。 */
export function qrModules(value: string): { size: number; path: string; count: number } {
  const code = qrcode(0, "M");
  code.addData(value, "Byte");
  code.make();
  const size = code.getModuleCount();
  let path = "";
  let count = 0;
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      if (code.isDark(row, col)) {
        path += `M${col + 4},${row + 4}h1v1h-1z`;
        count++;
      }
    }
  }
  return { size: size + 8, path, count };
}
