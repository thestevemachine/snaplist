"use client";
import { useLayoutEffect, useRef } from "react";
// Preserve the edited field's screen position through synchronous validation and
// autosave renders. Explicit navigation and normal touch scrolling remain free.
export function useStableFormViewport() {
  const pending=useRef<{element:HTMLElement;top:number}|null>(null);
  const capture=(event:React.FormEvent<HTMLElement>)=>{
    const element=event.target;
    if(element instanceof HTMLElement && element.matches("input,textarea,select"))pending.current={element,top:element.getBoundingClientRect().top};
  };
  useLayoutEffect(()=>{
    const saved=pending.current;pending.current=null;
    if(!saved || !saved.element.isConnected || document.activeElement!==saved.element)return;
    const delta=saved.element.getBoundingClientRect().top-saved.top;
    if(Math.abs(delta)>1)window.scrollBy({top:delta,behavior:"instant"});
  });
  return {onInputCapture:capture,onChangeCapture:capture};
}

// Measuring a hidden clone avoids briefly collapsing the focused textarea,
// which otherwise makes mobile Safari move the page while typing.
export function sizeTextarea(element:HTMLTextAreaElement) {
  if(!element.getClientRects().length)return;
  const clone=element.cloneNode() as HTMLTextAreaElement;
  clone.removeAttribute("id");clone.removeAttribute("name");clone.removeAttribute("aria-label");clone.setAttribute("aria-hidden","true");clone.tabIndex=-1;
  clone.value=element.value;
  Object.assign(clone.style,{position:"fixed",left:"-10000px",top:"0",height:"0",minHeight:"0",width:`${element.getBoundingClientRect().width}px`,visibility:"hidden",pointerEvents:"none"});
  element.parentElement?.appendChild(clone);
  const height=`${clone.scrollHeight+4}px`;clone.remove();
  if(element.style.height!==height)element.style.height=height;
}
