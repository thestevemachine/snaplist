// ZIP STORE: JPEG/HEIC photos are already compressed. Keep Blob parts separate
// and read only one photo at a time for CRC, rather than duplicating the batch.
export type ZipFile = { name: string; blob: Blob };
const table = Array.from({length:256}, (_, n) => {
  for (let i=0;i<8;i++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
function crc32(bytes: Uint8Array) {
  let value = 0xffffffff;
  for (const byte of bytes) value = table[(value ^ byte) & 255] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}
function header(size:number) { const bytes=new Uint8Array(size); return {bytes,view:new DataView(bytes.buffer)}; }
export async function zipFiles(files: ZipFile[]) {
  if (files.length > 65535) throw Error("Zu viele Dateien für einen Download. Bitte kleinere Batches verwenden.");
  const parts: BlobPart[] = [], directory: BlobPart[] = [];
  let offset=0, directorySize=0;
  for (const file of files) {
    if (!file.name || file.name.startsWith("/") || file.name.split("/").some(part=>part==="..") || file.name.includes("\\")) throw Error("Ungültiger Dateiname.");
    const name=new TextEncoder().encode(file.name), size=file.blob.size;
    if (name.length>65535 || offset+size+name.length+30>0xffffffff) throw Error("Der Download ist zu groß. Bitte kleinere Batches verwenden.");
    const crc=crc32(new Uint8Array(await file.blob.arrayBuffer()));
    const local=header(30);local.view.setUint32(0,0x04034b50,true);local.view.setUint16(4,20,true);
    local.view.setUint16(6,0x800,true);local.view.setUint16(12,33,true);
    local.view.setUint32(14,crc,true);local.view.setUint32(18,size,true);local.view.setUint32(22,size,true);local.view.setUint16(26,name.length,true);
    parts.push(local.bytes,name,file.blob);
    const central=header(46);central.view.setUint32(0,0x02014b50,true);central.view.setUint16(4,20,true);central.view.setUint16(6,20,true);
    central.view.setUint16(8,0x800,true);central.view.setUint16(14,33,true);
    central.view.setUint32(16,crc,true);central.view.setUint32(20,size,true);central.view.setUint32(24,size,true);central.view.setUint16(28,name.length,true);central.view.setUint32(42,offset,true);
    directory.push(central.bytes,name);directorySize+=46+name.length;offset+=30+name.length+size;
  }
  if(offset+directorySize+22>0xffffffff)throw Error("Der Download ist zu groß. Bitte kleinere Batches verwenden.");
  const end=header(22);end.view.setUint32(0,0x06054b50,true);end.view.setUint16(8,files.length,true);end.view.setUint16(10,files.length,true);end.view.setUint32(12,directorySize,true);end.view.setUint32(16,offset,true);
  return new Blob([...parts,...directory,end.bytes],{type:"application/zip"});
}
