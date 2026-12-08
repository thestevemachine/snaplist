import { expect, it } from "vitest";
import sharp from "sharp";
import { publishableImages } from "../../lib/relister/images";
import { ebayPlaceholder } from "./ebay-placeholder-fixture";
const image = (data:Buffer)=>({mediaType:"image/jpeg",data:data.toString("base64")});
it("uses all eleven original photos while omitting only the exact eBay unavailable icon",async()=>{
 const photo=image(await sharp({create:{width:1600,height:1200,channels:3,background:"white"}}).jpeg().toBuffer());
 const inputs=Array.from({length:12},(_,i)=>i===8?image(ebayPlaceholder):{...photo,index:i});
 const result=await publishableImages(inputs);
 expect(result.images).toEqual(inputs.filter((_,i)=>i!==8));expect(result.omitted).toEqual([9]);
 expect(inputs).toHaveLength(12);
});
it("rejects genuine small product photos instead of silently omitting or enlarging them",async()=>{
 const small=image(await sharp({create:{width:80,height:80,channels:3,background:"red"}}).jpeg().toBuffer());
 await expect(publishableImages([small])).rejects.toThrow('80 × 80');
});
it("does not allow publishing when only unavailable icons remain",async()=>{
 await expect(publishableImages([image(ebayPlaceholder)])).rejects.toThrow('Keine verfügbaren großen Originalfotos');
});
