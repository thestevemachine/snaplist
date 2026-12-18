import { expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { batchDownload } from "../lib/batch-download";
import { zipFiles } from "../lib/zip-download";
import type { ItemGroup, Photo } from "../lib/types";
const photo=(id:string)=>({id,previewUrl:"data:image/jpeg;base64,YWJj",data:"YWJj",mediaType:"image/jpeg"}) as Photo;
const group={id:"g",sku:"65-23629",name:"Brille",status:"done",photoIds:["a","b"],listing:{title:"Brille",description:"My description"}} as ItemGroup;
async function unzip(blob:Blob) {
 const bytes=Buffer.from(await blob.arrayBuffer());
 return JSON.parse(execFileSync("python3",["-c", "import sys,zipfile,io,json;z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()));assert z.testzip() is None;print(json.dumps({n:z.read(n).decode('utf-8') for n in z.namelist()}))"],{input:bytes}).toString());
}
it("downloads original assets, all group photos, and unassigned photos in one valid ZIP",async()=>{
 const photos=[photo("a"),photo("b"),photo("unassigned")];
 const read=vi.fn(async(id:string)=>id==="a"?{...photo(id),original:new Blob(["original full size"],{type:"image/png"})}:photo(id));
 const result=await batchDownload([group],photos,read);
 expect(result.count).toBe(3);expect(result.missing).toEqual([]);
 const files=await unzip(result.blob);
 expect(files["001-65-23629/001.png"]).toBe("original full size");
 expect(files["001-65-23629/002.jpg"]).toBe("abc");
 expect(files["Weitere-Fotos/003.jpg"]).toBe("abc");
 expect(JSON.parse(files["ebay-listings.json"])[0].sku).toBe("65-23629");
 expect(files["ebay-listings.csv"]).toContain("My description");
});
it("falls back to available local images and reports inaccessible photos",async()=>{
 const result=await batchDownload([{...group,sku:"../../invalid",photoIds:["a","missing"]}],[photo("a")],async()=>{throw Error("blocked")});
 expect(result.count).toBe(1);expect(result.missing).toEqual(["missing"]);
 const files=await unzip(result.blob);expect(files["Fehlende-Fotos.txt"]).toContain("missing");
 expect(Object.keys(files).some(n=>n.includes("../"))).toBe(false);
});
it("never reports a successful photo export when none of the photos is available",async()=>{
 await expect(batchDownload([group],[],async()=>undefined)).rejects.toThrow("Keine Bilddateien");
});
it("round-trips Unicode ZIP filenames and rejects traversal",async()=>{
 expect(await unzip(await zipFiles([{name:"Brillen/Grün ü.txt",blob:new Blob(["äöü"])}]))).toEqual({"Brillen/Grün ü.txt":"äöü"});
 await expect(zipFiles([{name:"../bad",blob:new Blob(["bad"])}])).rejects.toThrow("Dateiname");
});
