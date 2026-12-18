import { defineConfig, devices } from "@playwright/test";
import base from "./playwright.config";
export default defineConfig({...base,testMatch:"batch-editing.spec.ts",projects:[
 {name:"chromium",use:{...devices["Desktop Chrome"]}},
 {name:"iphone-mobile",use:{...devices["iPhone 13"],defaultBrowserType:"chromium"}},
]});
