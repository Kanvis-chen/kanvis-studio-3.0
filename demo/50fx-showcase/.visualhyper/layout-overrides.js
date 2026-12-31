(function(){"use strict";
  const kanvisOriginalTextMarkup=new WeakMap();
  function kanvisCompactText(value){return String(value==null?"":value).replace(/\s+/g," ").trim()}
  function kanvisTextPoint(root,offset){
    const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
    let node=walker.nextNode(),consumed=0,last=null;
    while(node){
      last=node;
      const length=(node.nodeValue||"").length;
      if(offset<=consumed+length)return {node:node,offset:Math.max(0,offset-consumed)};
      consumed+=length;
      node=walker.nextNode();
    }
    return last?{node:last,offset:(last.nodeValue||"").length}:{node:root,offset:root.childNodes.length};
  }
  function kanvisTextFragment(value){
    const fragment=document.createDocumentFragment();
    String(value).split(/\r?\n/).forEach(function(part,index){
      if(index)fragment.appendChild(document.createElement("br"));
      if(part)fragment.appendChild(document.createTextNode(part));
    });
    return fragment;
  }
  function kanvisSetEditableText(target,value){
    if(!target)return;
    let original=kanvisOriginalTextMarkup.get(target);
    if(!original){original={html:target.innerHTML,text:target.textContent||""};kanvisOriginalTextMarkup.set(target,original)}
    const next=String(value==null?"":value);
    target.innerHTML=original.html;
    if(kanvisCompactText(next)===kanvisCompactText(original.text))return;
    const previous=target.textContent||"";
    let prefix=0;
    while(prefix<previous.length&&prefix<next.length&&previous[prefix]===next[prefix])prefix++;
    let suffix=0;
    while(suffix<previous.length-prefix&&suffix<next.length-prefix&&previous[previous.length-1-suffix]===next[next.length-1-suffix])suffix++;
    const start=kanvisTextPoint(target,prefix);
    const end=kanvisTextPoint(target,previous.length-suffix);
    const range=document.createRange();
    range.setStart(start.node,start.offset);
    range.setEnd(end.node,end.offset);
    range.deleteContents();
    const replacement=next.slice(prefix,next.length-suffix);
    if(replacement)range.insertNode(kanvisTextFragment(replacement));
  }
  function kanvisSafeLayerId(value){return String(value==null?"":value).replace(/[^a-zA-Z0-9._-]/g,"")}
  function kanvisLayerTarget(id){
    const safe=kanvisSafeLayerId(id);
    const declared=document.querySelector('[data-editable-layer="'+safe+'"]');
    if(declared)return declared;
    if(safe.indexOf("avatar-")===0){
      const av=document.getElementById("avatar-wrap");
      if(av)return av;
    }
    const short=safe.replace(/^(?:layer|scene)-/,"");
    return document.getElementById(safe)||document.getElementById("host-"+short)||document.getElementById(short)||document.getElementById("source-"+short);
  }
  function kanvisRenameClone(root,sourceId,nextId){
    const source=kanvisSafeLayerId(sourceId),next=kanvisSafeLayerId(nextId);
    const nodes=[root].concat(Array.from(root.querySelectorAll("[data-editable-layer],[data-editable-text],[data-card-id]")));
    nodes.forEach(function(node){
      if(node.dataset.editableLayer===source)node.dataset.editableLayer=next;
      if(node.dataset.editableText===source)node.dataset.editableText=next;
      if(node.dataset.cardId===source)node.dataset.cardId=next;
    });
    if(root.id)root.id=root.id+"--"+next;
  }
  function kanvisResolveLayerTarget(layer){
    let target=kanvisLayerTarget(layer.id);
    if(target||!layer.sourceLayerId)return target;
    const sourceTarget=kanvisLayerTarget(layer.sourceLayerId);
    if(!sourceTarget)return null;
    const sourceClip=sourceTarget.matches(".clip")?sourceTarget:sourceTarget.closest(".clip");
    if(!sourceClip||!sourceClip.parentNode)return null;
    const clone=sourceClip.cloneNode(true);
    kanvisRenameClone(clone,layer.sourceLayerId,layer.id);
    clone.dataset.kanvisDerivedLayer=kanvisSafeLayerId(layer.id);
    if(clone.classList.contains("card-host"))clone.style.opacity="1";
    sourceClip.parentNode.insertBefore(clone,sourceClip.nextSibling);
    target=kanvisLayerTarget(layer.id);
    return target;
  }
  function kanvisApplyMotionSlots(layer){
    if(!layer||!layer.motionProps||typeof layer.motionProps!=="object")return;
    const slots=layer.motionProps.textSlots;
    if(!slots||typeof slots!=="object")return;
    const setter=typeof window.__KANVIS_SET_EDITABLE_TEXT__==="function"?window.__KANVIS_SET_EDITABLE_TEXT__:kanvisSetEditableText;
    Object.keys(slots).forEach(function(key){
      const safeKey=kanvisSafeLayerId(key);
      const el=document.querySelector('[data-kanvis-slot="'+safeKey+'"]');
      if(el&&typeof slots[key]==="string")setter(el,slots[key]);
    });
  }
  function kanvisApplyTypography(target,layer){
    if(!target||!layer)return;
    const safeId=kanvisSafeLayerId(layer.id);
    const nodes=Array.from(document.querySelectorAll('[data-editable-text="'+safeId+'"]'));
    const styleNodes=nodes.length?nodes:[target];
    const ts=layer.textStyle;
    if(ts&&typeof ts==="object"){
      if(ts.fontFamily){
        target.style.fontFamily=String(ts.fontFamily);
        target.dataset.kanvisStyled="1";
        target.querySelectorAll("*").forEach(function(child){
          if(child&&child.style){
            child.style.fontFamily=String(ts.fontFamily);
            child.dataset.kanvisFontApplied="1";
          }
        });
      }
      styleNodes.forEach(function(styleNode){
        if(!styleNode)return;
        styleNode.dataset.kanvisStyled="1";
        if(ts.fontFamily)styleNode.style.fontFamily=String(ts.fontFamily);
        if(Number.isFinite(ts.fontSize))styleNode.style.fontSize=ts.fontSize+"px";
        if(Number.isFinite(ts.fontWeight))styleNode.style.fontWeight=String(ts.fontWeight);
        if(ts.color){
          styleNode.style.color=String(ts.color);
          styleNode.querySelectorAll("span").forEach(function(sp){
            if(!sp.dataset.kanvisOrigColor)sp.dataset.kanvisOrigColor=sp.style.color||"__CSS__";
            sp.style.color=String(ts.color);
          });
        }
        if(ts.backgroundColor)styleNode.style.background=String(ts.backgroundColor);
        if(ts.textAlign)styleNode.style.textAlign=String(ts.textAlign);
      });
    }else{
      if(target.dataset&&target.dataset.kanvisStyled==="1"){
        target.style.fontFamily="";
        delete target.dataset.kanvisStyled;
      }
      target.querySelectorAll('[data-kanvis-font-applied="1"]').forEach(function(child){
        child.style.fontFamily="";
        delete child.dataset.kanvisFontApplied;
      });
      styleNodes.forEach(function(styleNode){
        if(!styleNode||!styleNode.dataset||styleNode.dataset.kanvisStyled!=="1")return;
        styleNode.style.fontFamily="";
        styleNode.style.fontSize="";
        styleNode.style.fontWeight="";
        styleNode.style.color="";
        styleNode.style.background="";
        styleNode.style.textAlign="";
        styleNode.querySelectorAll("span[data-kanvis-orig-color]").forEach(function(sp){
          sp.style.color=sp.dataset.kanvisOrigColor==="__CSS__"?"":sp.dataset.kanvisOrigColor;
          delete sp.dataset.kanvisOrigColor;
        });
        delete styleNode.dataset.kanvisStyled;
      });
    }
  }
  function kanvisApplySingleAvatarBox(target,layer){
    if(!target||!layer)return;
    target.style.inset="auto";
    target.style.left=layer.x+"px";target.style.top=layer.y+"px";
    target.style.width=layer.width+"px";target.style.height=layer.height+"px";
    if(Math.abs(layer.rotation||0)>0.001){
      target.style.transform="rotate("+layer.rotation+"deg)";
      target.dataset.kanvisRotated="1";
    }else if(target.dataset.kanvisRotated==="1"){
      target.style.transform="";
      delete target.dataset.kanvisRotated;
    }
    target.style.display=layer.visible===false?"none":"";
    if(Number.isFinite(layer.opacity))target.style.opacity=String(layer.opacity);
    if(layer.borderRadius){
      const br=typeof layer.borderRadius==="number"?layer.borderRadius+"px":String(layer.borderRadius);
      target.style.borderRadius=br;
      target.style.overflow="hidden";
    }
  }
  function kanvisSyncActiveAvatar(timeSeconds,fps){
    const list=window.__KANVIS_AVATAR_LAYERS__;
    if(!Array.isArray(list)||!list.length)return;
    const av=document.getElementById("avatar-wrap");
    if(!av)return;
    const useFps=Math.max(1,Number(fps)||30);
    const frame=Math.max(0,Math.round((Number(timeSeconds)||0)*useFps));
    let active=null;
    for(let i=0;i<list.length;i++){
      const item=list[i];
      if(!item||item.deleted)continue;
      const st=Number(item.startFrame||0),du=Number(item.durationFrames||1);
      if(frame>=st&&frame<st+du){active=item;break;}
    }
    if(!active)active=list[0];
    if(active)kanvisApplySingleAvatarBox(av,active);
  }
  function kanvisApplyLayerOverride(layer,fps){
    if(!layer||typeof layer.id!=="string")return;
    if(layer.id.indexOf("avatar-")===0){
      return;
    }
    const target=kanvisResolveLayerTarget(layer);
    if(!target)return;
    const clip=target.matches(".clip")?target:target.closest(".clip");
    if(clip&&Number.isFinite(layer.startFrame)&&Number.isFinite(layer.durationFrames)){
      clip.dataset.start=String(layer.startFrame/fps);
      clip.dataset.duration=String(layer.durationFrames/fps);
      if(Number.isFinite(layer.mediaStartFrame))clip.dataset.mediaStart=String(layer.mediaStartFrame/fps);
    }
    const isTimedClip=Boolean(clip)||target.classList.contains("scene")||target.classList.contains("sub-clip");
    target.style.inset="auto";
    target.style.left=layer.x+"px";target.style.top=layer.y+"px";
    target.style.width=layer.width+"px";target.style.height=layer.height+"px";
    if(Math.abs(layer.rotation||0)>0.001){
      target.style.transform="rotate("+layer.rotation+"deg)";
      target.dataset.kanvisRotated="1";
    }else if(target.dataset.kanvisRotated==="1"){
      target.style.transform="";
      delete target.dataset.kanvisRotated;
    }
    target.dataset.kanvisOpacity=String(Number.isFinite(layer.opacity)?layer.opacity:1);
    if(!isTimedClip){
      target.style.opacity=String(layer.opacity);
    }else if(Number.isFinite(layer.opacity)&&layer.opacity<0.999){
      target.style.setProperty("--kanvis-layer-opacity",String(layer.opacity));
    }
    target.style.display=layer.visible?"":"none";
    if(layer.borderRadius){
      const br=typeof layer.borderRadius==="number"?layer.borderRadius+"px":String(layer.borderRadius);
      target.style.borderRadius=br;
      target.style.overflow="hidden";
    }
    if(layer.objectFit){
      const media=target.tagName==="VIDEO"||target.tagName==="IMG"?target:target.querySelector("video,img");
      if(media){media.style.objectFit=String(layer.objectFit);if(layer.objectPosition)media.style.objectPosition=String(layer.objectPosition);}
      target.style.overflow=target.style.overflow||"hidden";
    }else if(layer.objectPosition){
      const media=target.tagName==="VIDEO"||target.tagName==="IMG"?target:target.querySelector("video,img");
      if(media)media.style.objectPosition=String(layer.objectPosition);
    }
    const text=document.querySelector('[data-editable-text="'+kanvisSafeLayerId(layer.id)+'"]')||(layer.id==="layer-subtitle-band"?document.getElementById("subtitle-text"):null)||target;
    if(text&&typeof layer.text==="string"&&text.hasAttribute&&text.hasAttribute("data-editable-text"))kanvisSetEditableText(text,layer.text);
    kanvisApplyMotionSlots(layer);
    kanvisApplyTypography(target,layer);
  }
  function kanvisApplyLayoutOverrides(payload){
    if(!payload||!Array.isArray(payload.layers))return;
    const stage=document.querySelector("[data-composition-id]");
    const fps=Math.max(1,Number(stage&&stage.dataset.fps)||30);
    window.__KANVIS_FPS__=fps;
    const avatars=payload.layers.filter(function(l){return l&&typeof l.id==="string"&&l.id.indexOf("avatar-")===0&&!l.deleted;});
    avatars.sort(function(a,b){return Number(a.startFrame||0)-Number(b.startFrame||0);});
    window.__KANVIS_AVATAR_LAYERS__=avatars;
    payload.layers.forEach(function(layer){kanvisApplyLayerOverride(layer,fps)});
    kanvisSyncActiveAvatar(window.__KANVIS_LAST_SEEK_TIME__||0,fps);
    if(typeof window.__hfSeek==="function"&&Number.isFinite(window.__KANVIS_LAST_SEEK_TIME__)){
      window.__hfSeek(window.__KANVIS_LAST_SEEK_TIME__);
    }
  }

window.__KANVIS_SET_EDITABLE_TEXT__=kanvisSetEditableText;window.__KANVIS_APPLY_LAYOUT_OVERRIDES__=kanvisApplyLayoutOverrides;window.__KANVIS_LAYOUT_OVERRIDES__={"schemaVersion":"1","editRevision":6,"layers":[{"id":"video-avatar-clean","x":0,"y":0,"width":1920,"height":1080,"rotation":0,"opacity":1,"visible":true,"startFrame":0,"durationFrames":3465},{"id":"fx-01-dollyzoom","x":48,"y":150,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":0,"durationFrames":66,"text":"希区柯克变焦","motionProps":{"title":"希区柯克变焦","subtitle":"Dolly Zoom 空间张力","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#2fd6a3"}},{"id":"fx-02-kenburnsbreath","x":1090,"y":190,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":60,"durationFrames":66,"text":"呼吸感微推","motionProps":{"title":"呼吸感微推","subtitle":"Ken Burns 1.0→1.06","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#38bdf8"}},{"id":"fx-03-punchzoomhighlight","x":48,"y":230,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":120,"durationFrames":66,"text":"金句瞬间强推","motionProps":{"title":"金句瞬间强推","subtitle":"Punch Zoom + 聚焦","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#fde047"}},{"id":"fx-04-spatialcamera","x":1050,"y":160,"width":820,"height":360,"rotation":0,"opacity":1,"visible":true,"startFrame":180,"durationFrames":66,"text":"3D 空间镜头","motionProps":{"title":"3D 空间镜头","subtitle":"透视推拉摇移","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#f472b6"}},{"id":"fx-05-cameratrackpan","x":48,"y":190,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":240,"durationFrames":66,"text":"镜头横向平移","motionProps":{"title":"镜头横向平移","subtitle":"Camera Track Pan","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#a78bfa"}},{"id":"fx-06-whippanblur","x":1090,"y":230,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":300,"durationFrames":66,"text":"甩镜转场","motionProps":{"title":"甩镜转场","subtitle":"Whip Pan Motion Blur","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#fb7185"}},{"id":"fx-07-parallaxscroll","x":48,"y":160,"width":820,"height":360,"rotation":0,"opacity":1,"visible":true,"startFrame":360,"durationFrames":66,"text":"多维视差滚动","motionProps":{"title":"多维视差滚动","subtitle":"前中后三层景深","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#34d399"}},{"id":"fx-08-overviewtodetail","x":1050,"y":160,"width":820,"height":360,"rotation":0,"opacity":1,"visible":true,"startFrame":420,"durationFrames":66,"text":"全景 → 局部聚焦","motionProps":{"title":"全景 → 局部聚焦","subtitle":"架构拆解专属运镜","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#60a5fa"}},{"id":"fx-09-screenzoomcallout","x":48,"y":230,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":480,"durationFrames":66,"text":"关键按钮放大框选","motionProps":{"title":"关键按钮放大框选","subtitle":"教程演示必备","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#2fd6a3"}},{"id":"fx-10-textbehindsubject","x":160,"y":40,"width":1600,"height":280,"rotation":0,"opacity":1,"visible":true,"startFrame":540,"durationFrames":66,"text":"KANVIS","motionProps":{"title":"KANVIS","subtitle":"人物背后巨幕标题","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#38bdf8"}},{"id":"fx-11-mattingalpha","x":48,"y":190,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":600,"durationFrames":66,"text":"人像 Alpha 抠像","motionProps":{"title":"人像 Alpha 抠像","subtitle":"无缝合成前景层","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#fde047"}},{"id":"fx-12-dynamicreflow","x":1090,"y":230,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":660,"durationFrames":66,"text":"人物动态避让","motionProps":{"title":"人物动态避让","subtitle":"100% 文字零遮挡","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#f472b6"}},{"id":"fx-13-videoinset","x":1480,"y":720,"width":380,"height":280,"rotation":0,"opacity":1,"visible":true,"startFrame":720,"durationFrames":66,"text":"画中画角标","motionProps":{"title":"画中画角标","subtitle":"讲师同步陪讲","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#a78bfa"}},{"id":"fx-14-spotlightdim","x":80,"y":80,"width":1760,"height":920,"rotation":0,"opacity":1,"visible":true,"startFrame":780,"durationFrames":66,"text":"聚光灯压暗聚焦","motionProps":{"title":"聚光灯压暗聚焦","subtitle":"核心结论强突出","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#fb7185"}},{"id":"fx-15-comparesplit","x":48,"y":230,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":840,"durationFrames":66,"text":"传统剪辑 vs AI 动效","motionProps":{"title":"传统剪辑 vs AI 动效","subtitle":"左右双栏方案对比，优劣一目了然","value":"","item1":"手动 3 小时","item2":"一键 30 秒","item3":"要点三","accentColor":"#34d399"}},{"id":"fx-16-beforeafter","x":1090,"y":150,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":900,"durationFrames":66,"text":"包装前后对比","motionProps":{"title":"包装前后对比","subtitle":"滑杆式改造前后对照，直击效果提升","value":"","item1":"素颜纯口播","item2":"电影级高级感","item3":"要点三","accentColor":"#60a5fa"}},{"id":"fx-17-evidencecard","x":48,"y":190,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":960,"durationFrames":66,"text":"实测数据背书","motionProps":{"title":"实测数据背书","subtitle":"完播率提升 2.4 倍","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#2fd6a3"}},{"id":"fx-18-devicemockup","x":1090,"y":230,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":1020,"durationFrames":66,"text":"产品真机演示","motionProps":{"title":"产品真机演示","subtitle":"Kanvis Studio 工作台","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#38bdf8"}},{"id":"fx-19-fadeupentrance","x":48,"y":150,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":1080,"durationFrames":66,"text":"上浮渐显入场","motionProps":{"title":"上浮渐显入场","subtitle":"丝滑阻尼缓出","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#fde047"}},{"id":"fx-20-popinbounce","x":1090,"y":190,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":1140,"durationFrames":66,"text":"弹性缩放弹出","motionProps":{"title":"弹性缩放弹出","subtitle":"Spring Overshoot","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#f472b6"}},{"id":"fx-21-blurfocusin","x":48,"y":230,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":1200,"durationFrames":66,"text":"虚化对焦显现","motionProps":{"title":"虚化对焦显现","subtitle":"Blur → Sharp Focus","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#a78bfa"}},{"id":"fx-22-tiltin3d","x":1090,"y":150,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":1260,"durationFrames":66,"text":"3D 透视翻入","motionProps":{"title":"3D 透视翻入","subtitle":"RotateX / RotateY","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#fb7185"}},{"id":"fx-23-idlefloatdrift","x":48,"y":190,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":1320,"durationFrames":66,"text":"悬浮呼吸微漂移","motionProps":{"title":"悬浮呼吸微漂移","subtitle":"Idle Float Loop","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#34d399"}},{"id":"fx-24-magicmovemorph","x":1090,"y":230,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":1380,"durationFrames":66,"text":"神奇移动形变","motionProps":{"title":"神奇移动形变","subtitle":"Magic Move Morph","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#60a5fa"}},{"id":"fx-25-cardflip3d","x":48,"y":150,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":1440,"durationFrames":66,"text":"误区 → 真相","motionProps":{"title":"误区 → 真相","subtitle":"3D 翻转揭晓","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#2fd6a3"}},{"id":"fx-26-staggerwavelist","x":1090,"y":190,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":1500,"durationFrames":66,"text":"三步落地清单","motionProps":{"title":"三步落地清单","subtitle":"清单要点按 0.12s 错峰依次弹入，节奏明快","value":"","item1":"选定镜头","item2":"一键套用","item3":"直接导出","accentColor":"#38bdf8"}},{"id":"fx-27-stampslamshake","x":48,"y":230,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":1560,"durationFrames":66,"text":"核心真相","motionProps":{"title":"核心真相","subtitle":"重锤盖章强调","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#fde047"}},{"id":"fx-28-maskreveal","x":1090,"y":150,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":1620,"durationFrames":66,"text":"遮罩揭示展开","motionProps":{"title":"遮罩揭示展开","subtitle":"Clean Mask Reveal","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#f472b6"}},{"id":"fx-29-wipetransition","x":48,"y":190,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":1680,"durationFrames":66,"text":"光带划像切场","motionProps":{"title":"光带划像切场","subtitle":"Wipe Transition","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#a78bfa"}},{"id":"fx-30-scantransition","x":1090,"y":230,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":1740,"durationFrames":66,"text":"AI 激光扫描","motionProps":{"title":"AI 激光扫描","subtitle":"Scanline Transition","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#fb7185"}},{"id":"fx-31-titlereveal","x":48,"y":150,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":1800,"durationFrames":66,"text":"50 个口播高级镜头","motionProps":{"title":"50 个口播高级镜头","subtitle":"可视化全自动剪辑","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#34d399"}},{"id":"fx-32-highlighterswipe","x":1090,"y":190,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":1860,"durationFrames":66,"text":"这才是高完播的秘密","motionProps":{"title":"这才是高完播的秘密","subtitle":"荧光笔动态划重点","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#60a5fa"}},{"id":"fx-33-keywordburst","x":48,"y":230,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":1920,"durationFrames":66,"text":"效率提升 10X","motionProps":{"title":"效率提升 10X","subtitle":"关键词爆发","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#2fd6a3"}},{"id":"fx-34-wordcloudcycle","x":1090,"y":150,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":1980,"durationFrames":66,"text":"全场景覆盖","motionProps":{"title":"全场景覆盖","subtitle":"多标签/多行业关键词轮播高亮，适合列举场景","value":"","item1":"知识口播","item2":"商业IP","item3":"教程拆解","accentColor":"#38bdf8"}},{"id":"fx-35-counterticker","x":48,"y":190,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":2040,"durationFrames":66,"text":"内置动效模板","motionProps":{"title":"内置动效模板","subtitle":"持续更新中","value":"146+","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#fde047"}},{"id":"fx-36-metricfocus","x":1090,"y":230,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":2100,"durationFrames":66,"text":"平均完播率","motionProps":{"title":"平均完播率","subtitle":"较素颜口播 +140%","value":"68.5%","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#f472b6"}},{"id":"fx-37-linetrend","x":48,"y":150,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":2160,"durationFrames":66,"text":"月度播放增长曲线","motionProps":{"title":"月度播放增长曲线","subtitle":"折线随口播生长描边，直观展示增长曲线","value":"+320%","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#a78bfa"}},{"id":"fx-38-barchart","x":1090,"y":190,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":2220,"durationFrames":66,"text":"各渠道转化对比","motionProps":{"title":"各渠道转化对比","subtitle":"多维柱状图依次拔高，适合竞品/方案量化对比","value":"","item1":"视频号","item2":"抖音","item3":"小红书","accentColor":"#fb7185"}},{"id":"fx-39-trimpathflow","x":48,"y":230,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":2280,"durationFrames":66,"text":"AI 自动成片链路","motionProps":{"title":"AI 自动成片链路","subtitle":"SVG 箭头连线实时绘制，一步步讲透复杂链路","value":"","item1":"导入视频","item2":"AI 匹配","item3":"极速导出","accentColor":"#34d399"}},{"id":"fx-40-liquidglasscard","x":1090,"y":150,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":2340,"durationFrames":66,"text":"液态玻璃质感","motionProps":{"title":"液态玻璃质感","subtitle":"Liquid Glass 2026","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#60a5fa"}},{"id":"fx-41-glasspanel","x":48,"y":190,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":2400,"durationFrames":66,"text":"磨砂毛玻璃浮层","motionProps":{"title":"磨砂毛玻璃浮层","subtitle":"Frosted Glass Panel","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#2fd6a3"}},{"id":"fx-42-papercontrastcard","x":1090,"y":230,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":2460,"durationFrames":66,"text":"认知重构笔记","motionProps":{"title":"认知重构笔记","subtitle":"纸质高级感卡片","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#38bdf8"}},{"id":"fx-43-shallowdof","x":48,"y":150,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":2520,"durationFrames":66,"text":"浅景深焦外光斑","motionProps":{"title":"浅景深焦外光斑","subtitle":"f/1.4 Cinematic DoF","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#fde047"}},{"id":"fx-44-vignetteframe","x":80,"y":80,"width":1760,"height":920,"rotation":0,"opacity":1,"visible":true,"startFrame":2580,"durationFrames":66,"text":"电影感暗角画框","motionProps":{"title":"电影感暗角画框","subtitle":"Cinematic Vignette","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#f472b6"}},{"id":"fx-45-particlefield","x":48,"y":230,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":2640,"durationFrames":66,"text":"微尘光粒子氛围","motionProps":{"title":"微尘光粒子氛围","subtitle":"Ambient Particle Field","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#a78bfa"}},{"id":"fx-46-waveformmetric","x":1090,"y":150,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":2700,"durationFrames":66,"text":"口播语流卡点","motionProps":{"title":"口播语流卡点","subtitle":"节奏曲线同步","value":"120 BPM","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#fb7185"}},{"id":"fx-47-progressring","x":48,"y":190,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":2760,"durationFrames":66,"text":"核心步骤进度","motionProps":{"title":"核心步骤进度","subtitle":"缓动节奏控制","value":"85%","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#34d399"}},{"id":"fx-48-lowerthird","x":80,"y":820,"width":760,"height":180,"rotation":0,"opacity":1,"visible":true,"startFrame":2820,"durationFrames":66,"text":"Kanvis Studio","motionProps":{"title":"Kanvis Studio","subtitle":"AI 可视化动效工作台","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#60a5fa"}},{"id":"fx-49-chaptermarker","x":520,"y":36,"width":880,"height":120,"rotation":0,"opacity":1,"visible":true,"startFrame":2880,"durationFrames":66,"text":"03 / 实战调用演示","motionProps":{"title":"03 / 实战调用演示","subtitle":"共 5 章 · 当前第 3 章","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#2fd6a3"}},{"id":"fx-50-sfxbeattrack","x":1090,"y":190,"width":780,"height":320,"rotation":0,"opacity":1,"visible":true,"startFrame":2940,"durationFrames":66,"text":"SFX 音效卡点轨","motionProps":{"title":"SFX 音效卡点轨","subtitle":"Whoosh · Pop · Ding","value":"","item1":"要点一","item2":"要点二","item3":"要点三","accentColor":"#38bdf8"}}]};kanvisApplyLayoutOverrides(window.__KANVIS_LAYOUT_OVERRIDES__);})();
