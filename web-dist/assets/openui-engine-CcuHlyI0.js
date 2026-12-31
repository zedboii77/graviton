var sn=Object.defineProperty;var on=(e,n,t)=>n in e?sn(e,n,{enumerable:!0,configurable:!0,writable:!0,value:t}):e[n]=t;var Re=(e,n,t)=>on(e,typeof n!="symbol"?n+"":n,t);import{r as k,j as i,R as L}from"./react-vendor-CycvGi9z.js";import{F as Z,T as D,a as Se,H as xt,b as U,D as Q,c as $,d as K,C as ae,G as Ve,P as ee,B as Be,e as an,f as we,g as Me,h as gt,i as rn,L as bt,j as it,k as Ae,A as ln,l as cn,m as un,n as zt,I as Ot,o as Ge,S as dn,E as Pe,M as pn,p as hn,W as Bt,O as fn,q as mn,r as xn,s as Pt,t as Dt,u as gn,v as bn}from"./icons-vendor-CZ98SiBM.js";const ze="graviton-timeline-ui-v1",vn=60,pe=500,yn=250;let oe=null,re=null,vt=!1;function Ut(){try{return typeof window>"u"||!window.sessionStorage?null:window.sessionStorage}catch{return null}}function kn(){vt||typeof window>"u"||(vt=!0,window.addEventListener("pagehide",()=>{re!==null&&le()}))}function de(){if(oe)return oe;const e=new Map,n=Ut();if(n)try{const t=n.getItem(ze);if(t){const s=JSON.parse(t);if(s&&typeof s=="object"&&!Array.isArray(s))for(const[o,a]of Object.entries(s)){if(!o||!a||typeof a!="object"||Array.isArray(a))continue;const r=a,c=new Set;if(Array.isArray(r.e)){for(const d of r.e)typeof d=="string"&&d.length>0&&c.add(d);if(c.size>pe){const d=Array.from(c).slice(-pe);c.clear();for(const h of d)c.add(h)}}const l=new Set;if(Array.isArray(r.c)){for(const d of r.c)typeof d=="string"&&d.length>0&&!c.has(d)&&l.add(d);if(l.size>pe){const d=Array.from(l).slice(-pe);l.clear();for(const h of d)l.add(h)}}const u=typeof r.s=="number"&&Number.isFinite(r.s)&&r.s>=0?r.s:void 0,p=typeof r.v=="number"&&Number.isInteger(r.v)&&r.v>0?r.v:void 0;(c.size>0||l.size>0||u!==void 0||p!==void 0)&&e.set(o,{expanded:c,collapsed:l,...u!==void 0?{scrollTop:u}:{},...p!==void 0?{visibleCount:p}:{}})}}}catch{}return oe=e,e}function Wt(e){for(;e.size>vn;){const n=e.keys().next().value;if(n===void 0)break;e.delete(n)}}function le(){if(re!==null&&typeof window<"u"&&(window.clearTimeout(re),re=null),!oe)return;Wt(oe);const e=Ut();if(e)try{if(oe.size===0){e.removeItem(ze);return}const n={};for(const[t,s]of oe.entries()){const o={};s.expanded.size>0&&(o.e=Array.from(s.expanded)),s.collapsed.size>0&&(o.c=Array.from(s.collapsed)),s.scrollTop!==void 0&&(o.s=s.scrollTop),s.visibleCount!==void 0&&(o.v=s.visibleCount),(o.e||o.c||o.s!==void 0||o.v!==void 0)&&(n[t]=o)}Object.keys(n).length===0?e.removeItem(ze):e.setItem(ze,JSON.stringify(n))}catch{}}function jn(){typeof window>"u"||(kn(),re===null&&(re=window.setTimeout(()=>{re=null,le()},yn)))}function ot(e,n){const t=e.get(n);if(t)return e.delete(n),e.set(n,t),t;const s={expanded:new Set,collapsed:new Set};return e.set(n,s),Wt(e),s}function wn(e,n){const t=e.get(n);t&&t.expanded.size===0&&t.collapsed.size===0&&t.scrollTop===void 0&&t.visibleCount===void 0&&e.delete(n)}function De(e,n){if(!e||!n)return;const t=de().get(e);if(t){if(t.expanded.has(n))return!0;if(t.collapsed.has(n))return!1}}function Nn(e,n,t,s=!1){if(!e||!n)return;const o=de();if(t===s){const r=o.get(e);if(!r)return;const c=r.expanded.delete(n),l=r.collapsed.delete(n);if(!c&&!l)return;wn(o,e),le();return}const a=ot(o,e);if(t){const r=a.collapsed.delete(n);if(a.expanded.has(n)&&!r)return;for(a.expanded.add(n);a.expanded.size>pe;){const c=a.expanded.values().next().value;if(c===void 0)break;a.expanded.delete(c)}le()}else{const r=a.expanded.delete(n);if(a.collapsed.has(n)&&!r)return;for(a.collapsed.add(n);a.collapsed.size>pe;){const c=a.collapsed.values().next().value;if(c===void 0)break;a.collapsed.delete(c)}le()}}function Mi(e){var n;if(e)return(n=de().get(e))==null?void 0:n.scrollTop}function zi(e,n){if(!e||!Number.isFinite(n))return;const t=Math.max(0,Math.round(n)),s=de(),o=ot(s,e);o.scrollTop!==t&&(o.scrollTop=t,jn())}function Oi(e,n){var s;if(!e)return n;const t=(s=de().get(e))==null?void 0:s.visibleCount;return t!==void 0&&t>n?t:n}function Bi(e,n){if(!e||!Number.isInteger(n)||n<=0)return;const t=de(),s=ot(t,e);s.visibleCount!==n&&(s.visibleCount=n,le())}function Pi(e){if(!e)return;const n=de();n.has(e)&&(n.delete(e),le())}function Ft(e,n,t=!1){const s=e?`${e}\0${n}`:"",[o,a]=k.useState(()=>({key:s,override:e?De(e,n):void 0})),c=(o.key===s?o.override:e?De(e,n):void 0)??t,l=k.useCallback(u=>{a(p=>{const h=(p.key===s?p.override:e?De(e,n):void 0)??t,f=typeof u=="function"?u(h):u,m=f===t?void 0:f;return e&&Nn(e,n,f,t),p.key===s&&p.override===m?p:{key:s,override:m}})},[e,n,s,t]);return[c,l]}async function Sn(e){var o;if((o=navigator.clipboard)!=null&&o.writeText)try{await navigator.clipboard.writeText(e);return}catch{}const n=document.activeElement,t=document.createElement("textarea");t.value=e,t.readOnly=!0,t.style.cssText="position:fixed;top:0;left:0;opacity:0",((n==null?void 0:n.closest("dialog"))??document.body).appendChild(t),t.select();const s=document.execCommand("copy");if(t.remove(),n==null||n.focus({preventScroll:!0}),!s)throw new Error("The browser did not allow copying")}function Cn(e){const n=(e??"").trim().toLowerCase();return n?["ts","typescript","tsx","js","javascript","jsx","mjs","cjs"].includes(n)?"ts":["py","python","py3"].includes(n)?"python":["bash","sh","shell","zsh","fish"].includes(n)?"bash":["json","jsonc","json5"].includes(n)?"json":["css","scss","sass","less"].includes(n)?"css":["go","golang"].includes(n)?"go":["rs","rust"].includes(n)?"rust":["sql","postgres","postgresql","sqlite","mysql"].includes(n)?"sql":["yaml","yml"].includes(n)?"yaml":"plain":"plain"}const $n=new Set(["import","export","from","default","const","let","var","function","async","await","return","if","else","switch","case","break","continue","for","while","do","of","in","try","catch","finally","throw","new","class","extends","implements","interface","type","enum","namespace","declare","as","is","keyof","typeof","instanceof","void","delete","yield","static","public","private","protected","readonly","abstract","override","satisfies","true","false","null","undefined","this","super","infer","module"]),An=new Set(["string","number","boolean","unknown","never","any","object","symbol","bigint","Record","Partial","Required","Readonly","Pick","Omit","Promise","Array","Map","Set","React","Error"]),In=new Set(["def","class","import","from","as","return","yield","if","elif","else","for","while","break","continue","pass","try","except","finally","raise","with","async","await","lambda","and","or","not","in","is","global","nonlocal","assert","del","match","case","True","False","None"]),En=new Set(["int","str","float","bool","list","dict","set","tuple","bytes","object","Any","Optional","Union","List","Dict","Tuple","Set","Sequence","Mapping","Callable","Iterable"]),Ln=new Set(["if","then","else","elif","fi","case","esac","for","while","until","do","done","in","function","select","time","export","local","readonly","declare","unset","return","exit","source","eval","exec","set","shift","trap","true","false"]),Tn=new Set(["echo","printf","cd","pwd","ls","cat","head","tail","grep","rg","sed","awk","find","xargs","sort","uniq","wc","curl","wget","git","npm","npx","bun","pnpm","yarn","node","tsx","python","python3","pip","docker","kubectl","mkdir","rm","cp","mv","touch","chmod","chown","sudo","agy","test","read"]),_n=new Set(["package","import","func","return","var","const","type","struct","interface","map","chan","if","else","for","range","switch","case","default","break","continue","fallthrough","goto","defer","go","select","true","false","nil","iota"]),Rn=new Set(["string","int","int8","int16","int32","int64","uint","uint8","uint16","uint32","uint64","uintptr","float32","float64","complex64","complex128","bool","byte","rune","error","any"]),Mn=new Set(["fn","let","mut","const","static","pub","crate","mod","use","as","struct","enum","trait","impl","for","in","while","loop","if","else","match","return","break","continue","where","type","unsafe","async","await","move","dyn","ref","self","Self","super","true","false","extern"]),zn=new Set(["i8","i16","i32","i64","i128","isize","u8","u16","u32","u64","u128","usize","f32","f64","bool","char","str","String","Vec","Option","Result","Box","Arc","Rc","HashMap","HashSet"]),On=new Set(["SELECT","FROM","WHERE","INSERT","INTO","VALUES","UPDATE","SET","DELETE","CREATE","ALTER","DROP","TABLE","INDEX","VIEW","JOIN","INNER","LEFT","RIGHT","OUTER","FULL","CROSS","ON","AS","AND","OR","NOT","IN","IS","NULL","TRUE","FALSE","ORDER","BY","GROUP","HAVING","LIMIT","OFFSET","DISTINCT","UNION","ALL","CASE","WHEN","THEN","ELSE","END","ASC","DESC","PRIMARY","KEY","FOREIGN","REFERENCES","UNIQUE","DEFAULT","CHECK","CONSTRAINT","BEGIN","COMMIT","ROLLBACK","WITH","RECURSIVE","RETURNING","EXISTS","LIKE","ILIKE","BETWEEN","IF","CASCADE","TRUNCATE","EXPLAIN","ANALYZE"]),Bn=new Set(["INT","INTEGER","BIGINT","SMALLINT","TINYINT","TEXT","VARCHAR","CHAR","BOOLEAN","BOOL","DATE","TIME","TIMESTAMP","TIMESTAMPTZ","NUMERIC","DECIMAL","FLOAT","DOUBLE","REAL","JSON","JSONB","UUID","SERIAL","BIGSERIAL","BLOB","BYTEA"]);function P(e,n,t){return e.lastIndex=t,e.exec(n)}const Pn=/r(#*)"/y,Dn=/'[A-Za-z_][A-Za-z0-9_]*/y,Un=/(?:=>|===|!==|==|!=|<=|>=|&&|\|\||\?\?|\?\.|\.\.\.|::|<-|->|<<|>>|[+\-*/%=<>!&|^~?:])/y,Wn=/[rfbuRFBU]{0,2}(['"])/y,Fn=/@[A-Za-z_][A-Za-z0-9_.]*/y,Hn=/(?:->|:=|\*\*|\/\/|==|!=|<=|>=|[+\-*/%=<>!&|^~:])/y,Zn=/\$(?:\{[^}]+\}|[A-Za-z_][A-Za-z0-9_]*|[0-9@*?#$!-])/y,Vn=/--?[A-Za-z0-9][A-Za-z0-9_-]*/y,Gn=/(?:&&|\|\||>>|<<|2>&1|[|><;&=])/y,qn=/@[A-Za-z_-][A-Za-z0-9_-]*/y,Yn=/--[A-Za-z0-9_-]+/y,Xn=/#[0-9a-fA-F]{3,8}/y,Jn=/(?:[0-9]*\.[0-9]+|[0-9]+)(?:px|rem|em|vh|vw|vmin|vmax|ch|ex|s|ms|deg|rad|fr|%)?/y,Kn=/[.#]?[A-Za-z_-][A-Za-z0-9_-]*/y,Qn=/(?:<>|!=|<=|>=|\|\||::|[+\-*/%=<>])/y,es=/^\s*(?:---|\.\.\.)\s*$/,ts=/^(\s*)(-\s+)?/,ns=/([A-Za-z0-9_."'-]+)(\s*:)/y,ss=/[&*][A-Za-z0-9_-]+/y,is=/-?[0-9]+(?:\.[0-9]+)?(?=[\s,#]|$)/y,os=/(?:true|false|yes|no|null|~)(?=[\s,#\]]|$)/y;function ne(e,n,t){let s=n+1;for(;s<e.length;){const o=e[s];if(o==="\\"){s+=2;continue}if(o===t)return s+1;if(t!=="`"&&o===`
`)return s;s+=1}return e.length}function as(e,n,t){const s=t==='"'?'"""':"'''";let o=n+3;for(;o<e.length;){if(e[o]==="\\"){o+=2;continue}if(e.startsWith(s,o))return o+3;o+=1}return e.length}function Ie(e,n){let t=n;if(e[t]==="0"&&(e[t+1]==="x"||e[t+1]==="X"||e[t+1]==="b"||e[t+1]==="B"||e[t+1]==="o"||e[t+1]==="O")){for(t+=2;t<e.length&&/[0-9a-fA-F_]/.test(e[t]);)t+=1;return t}for(;t<e.length&&/[0-9_]/.test(e[t]);)t+=1;if(e[t]==="."&&/[0-9]/.test(e[t+1]??""))for(t+=1;t<e.length&&/[0-9_]/.test(e[t]);)t+=1;if((e[t]==="e"||e[t]==="E")&&/[0-9+-]/.test(e[t+1]??""))for(t+=1,(e[t]==="+"||e[t]==="-")&&(t+=1);t<e.length&&/[0-9_]/.test(e[t]);)t+=1;return e[t]==="n"&&(t+=1),t}function xe(e,n){let t=n;for(;t<e.length&&(e[t]===" "||e[t]==="	");)t+=1;return e[t]??""}function rs(e,n){const t=[],s=n==="ts"?$n:n==="go"?_n:Mn,o=n==="ts"?An:n==="go"?Rn:zn;let a=0;for(;a<e.length;){const r=e[a];if(r==="/"&&e[a+1]==="/"){const l=e.indexOf(`
`,a),u=l===-1?e.length:l;t.push({type:"comment",text:e.slice(a,u)}),a=u;continue}if(r==="/"&&e[a+1]==="*"){const l=e.indexOf("*/",a+2),u=l===-1?e.length:l+2;t.push({type:"comment",text:e.slice(a,u)}),a=u;continue}if(n==="rust"&&r==="r"&&(e[a+1]==='"'||e[a+1]==="#")){const l=P(Pn,e,a);if(l){const p=`"${l[1]}`,d=e.indexOf(p,a+l[0].length),h=d===-1?e.length:d+p.length;t.push({type:"string",text:e.slice(a,h)}),a=h;continue}}if(n==="rust"&&r==="'"&&/[A-Za-z_]/.test(e[a+1]??"")&&e[a+2]!=="'"){const l=P(Dn,e,a);if(l){t.push({type:"var",text:l[0]}),a+=l[0].length;continue}}if(r==='"'||r==="'"||n!=="rust"&&r==="`"){const l=ne(e,a,r);t.push({type:"string",text:e.slice(a,l)}),a=l;continue}if(/[0-9]/.test(r)||r==="."&&/[0-9]/.test(e[a+1]??"")){const l=Ie(e,a);t.push({type:"number",text:e.slice(a,l)}),a=l;continue}if(/[A-Za-z_$]/.test(r)){let l=a+1;for(;l<e.length&&/[A-Za-z0-9_$]/.test(e[l]);)l+=1;const u=e.slice(a,l),p=xe(e,l);let d=null;if(s.has(u))d="keyword";else if(n==="rust"&&e[l]==="!"){l+=1,t.push({type:"fn",text:e.slice(a,l)}),a=l;continue}else o.has(u)||/^[A-Z][A-Za-z0-9_]*$/.test(u)?d="type":p==="("?d="fn":(u==="console"||u==="window"||u==="document"||u==="process")&&(d="var");t.push({type:d,text:u}),a=l;continue}const c=P(Un,e,a);if(c){t.push({type:"operator",text:c[0]}),a+=c[0].length;continue}t.push({type:null,text:r}),a+=1}return t}function ls(e){const n=[];let t=0,s=!1;for(;t<e.length;){const o=e[t];if(o==="#"){const r=e.indexOf(`
`,t),c=r===-1?e.length:r;n.push({type:"comment",text:e.slice(t,c)}),t=c;continue}if(o==="'"||o==='"'||(o==="r"||o==="f"||o==="b"||o==="u"||o==="R"||o==="F"||o==="B"||o==="U")&&(e[t+1]==="'"||e[t+1]==='"'||e[t+2]==="'"||e[t+2]==='"')){const r=P(Wn,e,t);if(r){const c=r[0].length-1,l=r[1],u=l==='"'?'"""':"'''",p=e.startsWith(u,t+c)?as(e,t+c,l):ne(e,t+c,l);n.push({type:"string",text:e.slice(t,p)}),t=p,s=!1;continue}}if(o==="@"){const r=P(Fn,e,t);if(r){n.push({type:"fn",text:r[0]}),t+=r[0].length;continue}}if(/[0-9]/.test(o)){const r=Ie(e,t);n.push({type:"number",text:e.slice(t,r)}),t=r,s=!1;continue}if(/[A-Za-z_]/.test(o)){let r=t+1;for(;r<e.length&&/[A-Za-z0-9_]/.test(e[r]);)r+=1;const c=e.slice(t,r),l=xe(e,r);let u=null;In.has(c)?(u="keyword",s=c==="def"):s||l==="("?(u="fn",s=!1):En.has(c)||/^[A-Z][A-Za-z0-9_]*$/.test(c)?u="type":(c==="self"||c==="cls")&&(u="var"),n.push({type:u,text:c}),t=r;continue}const a=P(Hn,e,t);if(a){n.push({type:"operator",text:a[0]}),t+=a[0].length;continue}n.push({type:null,text:o}),t+=1}return n}function cs(e){const n=[];let t=0;for(;t<e.length;){const s=e[t];if(s==="#"){const a=e.indexOf(`
`,t),r=a===-1?e.length:a;n.push({type:"comment",text:e.slice(t,r)}),t=r;continue}if(s==='"'||s==="'"||s==="`"){const a=ne(e,t,s);n.push({type:"string",text:e.slice(t,a)}),t=a;continue}if(s==="$"){const a=P(Zn,e,t);if(a){n.push({type:"var",text:a[0]}),t+=a[0].length;continue}}if(s==="-"&&/[A-Za-z-]/.test(e[t+1]??"")){const a=P(Vn,e,t);if(a){n.push({type:"type",text:a[0]}),t+=a[0].length;continue}}if(/[0-9]/.test(s)){const a=Ie(e,t);n.push({type:"number",text:e.slice(t,a)}),t=a;continue}if(/[A-Za-z_]/.test(s)){let a=t+1;for(;a<e.length&&/[A-Za-z0-9_-]/.test(e[a]);)a+=1;const r=e.slice(t,a);let c=null;e[a]==="="?c="var":Ln.has(r)?c="keyword":(Tn.has(r)||xe(e,a)==="(")&&(c="fn"),n.push({type:c,text:r}),t=a;continue}const o=P(Gn,e,t);if(o){n.push({type:"operator",text:o[0]}),t+=o[0].length;continue}n.push({type:null,text:s}),t+=1}return n}function us(e){const n=[];let t=0;for(;t<e.length;){const s=e[t];if(s==="/"&&e[t+1]==="/"){const o=e.indexOf(`
`,t),a=o===-1?e.length:o;n.push({type:"comment",text:e.slice(t,a)}),t=a;continue}if(s==="/"&&e[t+1]==="*"){const o=e.indexOf("*/",t+2),a=o===-1?e.length:o+2;n.push({type:"comment",text:e.slice(t,a)}),t=a;continue}if(s==='"'){const o=ne(e,t,'"'),a=xe(e,o);n.push({type:a===":"?"var":"string",text:e.slice(t,o)}),t=o;continue}if(s==="-"&&/[0-9]/.test(e[t+1]??"")||/[0-9]/.test(s)){const o=t;s==="-"&&(t+=1);const a=Ie(e,t);n.push({type:"number",text:e.slice(o,a)}),t=a;continue}if(/[A-Za-z_]/.test(s)){let o=t+1;for(;o<e.length&&/[A-Za-z0-9_]/.test(e[o]);)o+=1;const a=e.slice(t,o),r=a==="true"||a==="false"||a==="null"?"keyword":null;n.push({type:r,text:a}),t=o;continue}if(s===":"||s===","){n.push({type:"operator",text:s}),t+=1;continue}n.push({type:null,text:s}),t+=1}return n}function ds(e){const n=[];let t=0;for(;t<e.length;){const s=e[t];if(s==="/"&&e[t+1]==="*"){const o=e.indexOf("*/",t+2),a=o===-1?e.length:o+2;n.push({type:"comment",text:e.slice(t,a)}),t=a;continue}if(s==="/"&&e[t+1]==="/"){const o=e.indexOf(`
`,t),a=o===-1?e.length:o;n.push({type:"comment",text:e.slice(t,a)}),t=a;continue}if(s==='"'||s==="'"){const o=ne(e,t,s);n.push({type:"string",text:e.slice(t,o)}),t=o;continue}if(s==="@"){const o=P(qn,e,t);if(o){n.push({type:"keyword",text:o[0]}),t+=o[0].length;continue}}if(s==="-"&&e[t+1]==="-"){const o=P(Yn,e,t);if(o){n.push({type:"var",text:o[0]}),t+=o[0].length;continue}}if(s==="#"&&/[0-9a-fA-F]/.test(e[t+1]??"")){const o=P(Xn,e,t);if(o){n.push({type:"number",text:o[0]}),t+=o[0].length;continue}}if(/[0-9]/.test(s)||s==="."&&/[0-9]/.test(e[t+1]??"")){const o=P(Jn,e,t);if(o){n.push({type:"number",text:o[0]}),t+=o[0].length;continue}}if(/[A-Za-z_.-]/.test(s)){const o=P(Kn,e,t);if(o){const a=o[0],r=xe(e,t+a.length);let c=null;r==="("?c="fn":(r===":"||a.startsWith(".")||a.startsWith("#"))&&(c="type"),n.push({type:c,text:a}),t+=a.length;continue}}if(":;{},()+>~*".includes(s)){n.push({type:"operator",text:s}),t+=1;continue}n.push({type:null,text:s}),t+=1}return n}function ps(e){const n=[];let t=0;for(;t<e.length;){const s=e[t];if(s==="-"&&e[t+1]==="-"){const a=e.indexOf(`
`,t),r=a===-1?e.length:a;n.push({type:"comment",text:e.slice(t,r)}),t=r;continue}if(s==="/"&&e[t+1]==="*"){const a=e.indexOf("*/",t+2),r=a===-1?e.length:a+2;n.push({type:"comment",text:e.slice(t,r)}),t=r;continue}if(s==="'"){const a=ne(e,t,"'");n.push({type:"string",text:e.slice(t,a)}),t=a;continue}if(s==='"'){const a=ne(e,t,'"');n.push({type:"var",text:e.slice(t,a)}),t=a;continue}if(/[0-9]/.test(s)){const a=Ie(e,t);n.push({type:"number",text:e.slice(t,a)}),t=a;continue}if(/[A-Za-z_]/.test(s)){let a=t+1;for(;a<e.length&&/[A-Za-z0-9_]/.test(e[a]);)a+=1;const r=e.slice(t,a),c=r.toUpperCase(),l=xe(e,a);let u=null;On.has(c)?u="keyword":Bn.has(c)?u="type":l==="("&&(u="fn"),n.push({type:u,text:r}),t=a;continue}const o=P(Qn,e,t);if(o){n.push({type:"operator",text:o[0]}),t+=o[0].length;continue}n.push({type:null,text:s}),t+=1}return n}function hs(e){const n=[];return e.split(`
`).forEach((s,o)=>{o>0&&n.push({type:null,text:`
`});let a=0;if(es.test(s)){n.push({type:"operator",text:s});return}const r=ts.exec(s);if(r&&r[0]&&(r[1]&&n.push({type:null,text:r[1]}),r[2]&&n.push({type:"operator",text:r[2]}),a=r[0].length),s[a]!=="#"){const l=P(ns,s,a);l&&(n.push({type:"var",text:l[1]}),n.push({type:"operator",text:l[2]}),a+=l[0].length)}let c=a;for(;c<s.length;){const l=s[c];if(l==="#"&&(c===a||/\s/.test(s[c-1]??""))){n.push({type:"comment",text:s.slice(c)});break}if(l==='"'||l==="'"){const u=ne(s,c,l);n.push({type:"string",text:s.slice(c,u)}),c=u;continue}if(l==="&"||l==="*"){const u=P(ss,s,c);if(u){n.push({type:"type",text:u[0]}),c+=u[0].length;continue}}if((l==="-"||l>="0"&&l<="9")&&(c===a||/[\s,[]/.test(s[c-1]??""))){const u=P(is,s,c);if(u){n.push({type:"number",text:u[0]}),c+=u[0].length;continue}}if((l==="t"||l==="f"||l==="y"||l==="n"||l==="~")&&(c===a||/[\s,[]/.test(s[c-1]??""))){const u=P(os,s,c);if(u){n.push({type:"keyword",text:u[0]}),c+=u[0].length;continue}}n.push({type:null,text:l}),c+=1}}),n}function fs(e,n){switch(n){case"ts":case"go":case"rust":return rs(e,n);case"python":return ls(e);case"bash":return cs(e);case"json":return us(e);case"css":return ds(e);case"sql":return ps(e);case"yaml":return hs(e);case"plain":return[{type:null,text:e}]}}const ms=5e4,xs=80,gs=3e5,bs=16e3,X=new Map;let Ue=0;function Ht(e,n,t){if(e.length>ms)return e.replace(/\r\n/g,`
`).split(`
`);const s=(t==null?void 0:t.cache)!==!1&&e.length<=bs,o=s?`${n??""}\0${e}`:"";if(s){const l=X.get(o);if(l!==void 0)return X.delete(o),X.set(o,l),l.nodes}const a=e.replace(/\r\n/g,`
`),r=Cn(n);let c;if(r==="plain")c=a.split(`
`);else{const l=fs(a,r),u=[[]],p=(d,h)=>{if(!h)return;const f=u[u.length-1];if(d===null){const x=f[f.length-1];typeof x=="string"?f[f.length-1]=x+h:f.push(h);return}const m=`${u.length-1}-${f.length}`;f.push(i.jsx("span",{className:`tok-${d}`,children:h},m))};for(const d of l){if(!d.text.includes(`
`)){p(d.type,d.text);continue}const h=d.text.split(`
`);for(let f=0;f<h.length;f+=1)f>0&&u.push([]),p(d.type,h[f])}c=u.map((d,h)=>d.length===0?"":d.length===1?d[0]:i.jsx(L.Fragment,{children:d},h))}if(s){const l=o.length;for(;X.size>=xs||X.size>0&&Ue+l>gs;){const u=X.keys().next().value;if(u===void 0)break;const p=X.get(u);X.delete(u),p&&(Ue-=p.chars)}X.set(o,{nodes:c,chars:l}),Ue+=l}return c}const We={dockerfile:{Icon:D,tone:"sh",label:"Dockerfile"},makefile:{Icon:D,tone:"sh",label:"Makefile"},"package.json":{Icon:we,tone:"json",label:"JSON"},"tsconfig.json":{Icon:we,tone:"ts",label:"TypeScript"},".gitignore":{Icon:U,tone:"config",label:"Git"},".env":{Icon:U,tone:"config",label:"Env"},".npmrc":{Icon:U,tone:"config",label:"Config"},"readme.md":{Icon:Z,tone:"md",label:"Markdown"},license:{Icon:Z,tone:"md",label:"License"}},yt={ts:{Icon:$,tone:"ts",label:"TypeScript"},mts:{Icon:$,tone:"ts",label:"TypeScript"},cts:{Icon:$,tone:"ts",label:"TypeScript"},tsx:{Icon:ae,tone:"tsx",label:"TSX"},jsx:{Icon:ae,tone:"tsx",label:"JSX"},js:{Icon:$,tone:"js",label:"JavaScript"},mjs:{Icon:$,tone:"js",label:"JavaScript"},cjs:{Icon:$,tone:"js",label:"JavaScript"},json:{Icon:we,tone:"json",label:"JSON"},jsonc:{Icon:we,tone:"json",label:"JSONC"},json5:{Icon:we,tone:"json",label:"JSON5"},css:{Icon:ee,tone:"css",label:"CSS"},scss:{Icon:ee,tone:"css",label:"SCSS"},sass:{Icon:ee,tone:"css",label:"Sass"},less:{Icon:ee,tone:"css",label:"Less"},html:{Icon:Ve,tone:"html",label:"HTML"},htm:{Icon:Ve,tone:"html",label:"HTML"},xml:{Icon:ae,tone:"html",label:"XML"},svg:{Icon:K,tone:"html",label:"SVG"},md:{Icon:Z,tone:"md",label:"Markdown"},mdx:{Icon:Z,tone:"md",label:"MDX"},txt:{Icon:Z,tone:"generic",label:"Text"},log:{Icon:Z,tone:"generic",label:"Log"},sh:{Icon:D,tone:"sh",label:"Shell"},bash:{Icon:D,tone:"sh",label:"Bash"},zsh:{Icon:D,tone:"sh",label:"Zsh"},fish:{Icon:D,tone:"sh",label:"Fish"},py:{Icon:$,tone:"py",label:"Python"},pyi:{Icon:$,tone:"py",label:"Python"},go:{Icon:$,tone:"go",label:"Go"},rs:{Icon:$,tone:"rust",label:"Rust"},c:{Icon:$,tone:"ts",label:"C"},h:{Icon:$,tone:"ts",label:"C Header"},cpp:{Icon:$,tone:"ts",label:"C++"},hpp:{Icon:$,tone:"ts",label:"C++ Header"},java:{Icon:$,tone:"rust",label:"Java"},kt:{Icon:$,tone:"css",label:"Kotlin"},swift:{Icon:$,tone:"rust",label:"Swift"},rb:{Icon:$,tone:"diff",label:"Ruby"},php:{Icon:$,tone:"css",label:"PHP"},sql:{Icon:Q,tone:"sql",label:"SQL"},sqlite:{Icon:Q,tone:"sql",label:"SQLite"},db:{Icon:Q,tone:"sql",label:"Database"},yml:{Icon:U,tone:"config",label:"YAML"},yaml:{Icon:U,tone:"config",label:"YAML"},toml:{Icon:U,tone:"config",label:"TOML"},ini:{Icon:U,tone:"config",label:"INI"},conf:{Icon:U,tone:"config",label:"Config"},env:{Icon:U,tone:"config",label:"Env"},lock:{Icon:U,tone:"config",label:"Lockfile"},csv:{Icon:gt,tone:"sh",label:"CSV"},tsv:{Icon:gt,tone:"sh",label:"TSV"},diff:{Icon:Se,tone:"diff",label:"Diff"},patch:{Icon:Se,tone:"diff",label:"Patch"},png:{Icon:K,tone:"image",label:"PNG"},jpg:{Icon:K,tone:"image",label:"JPEG"},jpeg:{Icon:K,tone:"image",label:"JPEG"},gif:{Icon:K,tone:"image",label:"GIF"},webp:{Icon:K,tone:"image",label:"WebP"},avif:{Icon:K,tone:"image",label:"AVIF"},ico:{Icon:K,tone:"image",label:"Icon"},zip:{Icon:Me,tone:"archive",label:"ZIP"},gz:{Icon:Me,tone:"archive",label:"GZip"},tar:{Icon:Me,tone:"archive",label:"Tar"},zst:{Icon:Me,tone:"archive",label:"Zstd"}},kt={ts:{Icon:$,tone:"ts",label:"TypeScript"},typescript:{Icon:$,tone:"ts",label:"TypeScript"},tsx:{Icon:ae,tone:"tsx",label:"TSX"},jsx:{Icon:ae,tone:"tsx",label:"JSX"},js:{Icon:$,tone:"js",label:"JavaScript"},javascript:{Icon:$,tone:"js",label:"JavaScript"},mjs:{Icon:$,tone:"js",label:"JavaScript"},cjs:{Icon:$,tone:"js",label:"JavaScript"},json:{Icon:Be,tone:"json",label:"JSON"},jsonc:{Icon:Be,tone:"json",label:"JSONC"},json5:{Icon:Be,tone:"json",label:"JSON5"},bash:{Icon:D,tone:"sh",label:"Bash"},sh:{Icon:D,tone:"sh",label:"Shell"},shell:{Icon:D,tone:"sh",label:"Shell"},zsh:{Icon:D,tone:"sh",label:"Zsh"},fish:{Icon:D,tone:"sh",label:"Fish"},console:{Icon:D,tone:"sh",label:"Console"},py:{Icon:$,tone:"py",label:"Python"},python:{Icon:$,tone:"py",label:"Python"},py3:{Icon:$,tone:"py",label:"Python"},css:{Icon:ee,tone:"css",label:"CSS"},scss:{Icon:ee,tone:"css",label:"SCSS"},sass:{Icon:ee,tone:"css",label:"Sass"},less:{Icon:ee,tone:"css",label:"Less"},html:{Icon:Ve,tone:"html",label:"HTML"},xml:{Icon:ae,tone:"html",label:"XML"},svg:{Icon:K,tone:"html",label:"SVG"},go:{Icon:$,tone:"go",label:"Go"},golang:{Icon:$,tone:"go",label:"Go"},rs:{Icon:$,tone:"rust",label:"Rust"},rust:{Icon:$,tone:"rust",label:"Rust"},sql:{Icon:Q,tone:"sql",label:"SQL"},postgres:{Icon:Q,tone:"sql",label:"PostgreSQL"},postgresql:{Icon:Q,tone:"sql",label:"PostgreSQL"},sqlite:{Icon:Q,tone:"sql",label:"SQLite"},mysql:{Icon:Q,tone:"sql",label:"MySQL"},yaml:{Icon:U,tone:"config",label:"YAML"},yml:{Icon:U,tone:"config",label:"YAML"},toml:{Icon:U,tone:"config",label:"TOML"},md:{Icon:xt,tone:"md",label:"Markdown"},markdown:{Icon:xt,tone:"md",label:"Markdown"},diff:{Icon:Se,tone:"diff",label:"Diff"},patch:{Icon:Se,tone:"diff",label:"Patch"},dockerfile:{Icon:D,tone:"sh",label:"Dockerfile"},docker:{Icon:D,tone:"sh",label:"Docker"},text:{Icon:Z,tone:"generic",label:"Plain Text"},txt:{Icon:Z,tone:"generic",label:"Plain Text"},plain:{Icon:Z,tone:"generic",label:"Plain Text"}};function vs(e,n=!1){if(n||e.endsWith("/"))return{Icon:an,tone:"dir",label:"Folder"};const t=e.split(/[?#]/)[0].replace(/:\d+(?:-\d+)?$/,""),s=(t.split("/").pop()??t).toLowerCase();if(We[s])return We[s];if(s.startsWith(".env"))return We[".env"];const o=s.lastIndexOf(".");if(o>0){const a=s.slice(o+1);if(yt[a])return yt[a]}return{Icon:rn,tone:"generic",label:"File"}}function Zt(e){const n=(e??"").trim().toLowerCase();return n?kt[n]?kt[n]:{Icon:ae,tone:"generic",label:(e==null?void 0:e.trim())||"Text"}:{Icon:Z,tone:"generic",label:"Text"}}function jt({path:e,isDirectory:n=!1,size:t=13,className:s=""}){const{Icon:o,tone:a}=vs(e,n);return i.jsx(o,{size:t,strokeWidth:1.85,className:`ft-ico ft-${a}${s?` ${s}`:""}`,"aria-hidden":"true"})}function at({language:e,size:n=13,className:t=""}){const{Icon:s,tone:o}=Zt(e);return i.jsx(s,{size:n,strokeWidth:1.85,className:`ft-ico ft-${o}${t?` ${t}`:""}`,"aria-hidden":"true"})}function te(e){return typeof e=="object"&&e!==null&&!Array.isArray(e)&&e.type==="element"&&typeof e.typeName=="string"&&Array.isArray(e.args)}const wt="<openui-lang>",Nt="</openui-lang>",ys=/^ {0,3}<openui-lang>/,ks=/root[ \t]*=[ \t]*Stack[ \t]*\(/,js=/^\s*root[ \t]*=[ \t]*Stack[ \t]*\(/;function ws(e){const n=e.split(`
`);for(const t of n){const s=t.trim();if(!(!s||s.startsWith("//")))return js.test(t)}return!1}function Ns(e){if(!e.includes("openui")&&!ks.test(e))return e;const n=e.replace(/\r\n/g,`
`).split(`
`),t=[];let s=0,o=!1;const a=r=>{const c=r.indexOf(Nt);if(c<0){t.push(r);return}const l=r.slice(0,c),u=r.slice(c+Nt.length).trim();l.trim()&&t.push(l),t.push("```"),u&&t.push(u),o=!1};for(;s<n.length;){const r=n[s];if(o){a(r),s+=1;continue}const c=/^( {0,3})(`{3,}|~{3,})([^\n]*)$/.exec(r);if(c){const l=c[1],u=c[2],p=u[0],d=u.length,h=c[3].trim(),f=[];let m=s+1,x=null;for(;m<n.length;){const w=n[m],j=/^( {0,3})(`{3,}|~{3,})[ \t]*$/.exec(w);if(j&&j[2][0]===p&&j[2].length>=d){x=w;break}f.push(w),m+=1}const g=f.join(`
`);let v=h;(h==="openui"||h===""&&ws(g))&&(v="openui-lang"),t.push(`${l}${u}${v}`);for(const w of f)t.push(w);x!==null?(t.push(x),s=m+1):s=m;continue}if(ys.test(r)){t.push("```openui-lang"),o=!0;const l=r.slice(r.indexOf(wt)+wt.length);l.trim()&&a(l),s+=1;continue}t.push(r),s+=1}return t.join(`
`)}function Ss(e){const n=[],t=e.replace(/\r\n/g,`
`);let s=0,o=1,a=1;const r=(c=1)=>{for(let l=0;l<c;l+=1)t[s]===`
`?(o+=1,a=1):a+=1,s+=1};for(;s<t.length;){const c=t[s];if(c===" "||c==="	"){r();continue}if(c===`
`){n.push({kind:"newline",value:`
`,line:o,col:a}),r();continue}if(c===";"){n.push({kind:"newline",value:";",line:o,col:a}),r();continue}if(c==="/"&&t[s+1]==="/"){for(;s<t.length&&t[s]!==`
`;)r();continue}if(c==="/"&&t[s+1]==="*"){for(r(2);s<t.length&&!(t[s]==="*"&&t[s+1]==="/");)r();s<t.length&&r(2);continue}if(c==='"'||c==="'"){const p=o,d=a,h=c;r();let f="",m=!1;for(;s<t.length;){const x=t[s];if(x==="\\"){if(r(),s>=t.length)break;const g=t[s];g==="n"?f+=`
`:g==="t"?f+="	":g==="r"?f+="\r":g==="\\"?f+="\\":g==='"'?f+='"':g==="'"?f+="'":f+=g,r();continue}if(x===h){r(),m=!0;break}f+=x,r()}n.push({kind:"string",value:f,line:p,col:d,...m?{}:{unterminated:!0}});continue}if(/[0-9]/.test(c)||c==="-"&&(/[0-9]/.test(t[s+1]??"")||t[s+1]==="."&&/[0-9]/.test(t[s+2]??""))){const p=o,d=a,h=s;for(c==="-"&&r();s<t.length&&/[0-9]/.test(t[s]);)r();if(t[s]==="."&&/[0-9]/.test(t[s+1]??""))for(r();s<t.length&&/[0-9]/.test(t[s]);)r();if((t[s]==="e"||t[s]==="E")&&/[0-9+-]/.test(t[s+1]??""))for(r(),(t[s]==="+"||t[s]==="-")&&r();s<t.length&&/[0-9]/.test(t[s]);)r();n.push({kind:"number",value:t.slice(h,s),line:p,col:d});continue}if(/[A-Za-z_$]/.test(c)){const p=o,d=a,h=s;for(r();s<t.length&&/[A-Za-z0-9_$-]/.test(t[s])&&t[s]!=="-";)r();n.push({kind:"ident",value:t.slice(h,s),line:p,col:d});continue}const u={"(":"lparen",")":"rparen","[":"lbracket","]":"rbracket","{":"lbrace","}":"rbrace",",":"comma",":":"colon","=":"equals"}[c];if(u){n.push({kind:u,value:c,line:o,col:a}),r();continue}n.push({kind:"unknown",value:c,line:o,col:a}),r()}return n.push({kind:"eof",value:"",line:o,col:a}),{tokens:n}}const Vt={Stack:["children"],Row:["children"],Card:["title","children"],Tabs:["tabs"],Tab:["label","children"],Details:["title","children"],Text:["markdown"],Badge:["label","tone"],Callout:["markdown","tone","title"],KeyValue:["items"],Table:["columns","rows"],Stat:["label","value","delta","tone"],Progress:["label","value","max"],Steps:["items","direction"],BarChart:["labels","series","unit","whole"],LineChart:["labels","series","unit"],Series:["name","values"],Choice:["name","options","label","multiple"],Input:["name","label","placeholder","multiline"],Slider:["name","min","max","label","step","value","unit"],DateInput:["name","label","time","value"],Button:["label","variant","value"]},Cs={Tabs:{children:0},Tab:{title:0},Details:{label:0},Text:{text:0,content:0},Badge:{text:0},Callout:{text:0,content:0},Stat:{title:0},Progress:{title:0},Series:{label:0},Button:{text:0}},Gt=new Set(Object.keys(Vt));function $s(e,n){var a;const t=Vt[e];if(!t)return-1;const s=t.indexOf(n);if(s>=0)return s;const o=(a=Cs[e])==null?void 0:a[n];return o!==void 0?o:-1}class As{constructor(n){Re(this,"tokens");Re(this,"pos",0);Re(this,"errors",[]);this.tokens=n}peek(n=0){return this.tokens[Math.min(this.pos+n,this.tokens.length-1)]}consume(){const n=this.peek();return this.pos<this.tokens.length-1&&(this.pos+=1),n}skipNewlines(){for(;this.peek().kind==="newline";)this.consume()}parseProgram(n=!1){const t=new Map;for(;this.peek().kind!=="eof"&&(this.skipNewlines(),this.peek().kind!=="eof");){const s=this.errors.length,o=this.peek();if(o.kind==="unknown"){for(this.errors.push(`Unexpected character "${o.value}" at line ${o.line}:${o.col}`);this.peek().kind!=="newline"&&this.peek().kind!=="eof";)this.consume();continue}if(o.kind!=="ident"){for(this.errors.push(`Expected statement identifier at line ${o.line}:${o.col}, got "${o.value||o.kind}"`);this.peek().kind!=="newline"&&this.peek().kind!=="eof";)this.consume();continue}if(o.value.startsWith("$")||o.value==="query"||o.value==="mutation"){for(this.errors.push(`State, queries and mutations are not supported ("${o.value}" at line ${o.line})`);this.peek().kind!=="newline"&&this.peek().kind!=="eof";)this.consume();continue}if(this.consume(),this.peek().kind!=="equals"){for(this.errors.push(`Expected "=" after "${o.value}" at line ${o.line}:${o.col}`);this.peek().kind!=="newline"&&this.peek().kind!=="eof";)this.consume();continue}this.consume(),this.skipNewlines();const r=this.parseExpr();if(this.peek().kind!=="newline"&&this.peek().kind!=="eof"){const c=this.peek();for(this.errors.push(`Unexpected token "${c.value}" after statement "${o.value}" at line ${c.line}:${c.col}`);this.peek().kind!=="newline"&&this.peek().kind!=="eof";)this.consume()}r&&(!n||this.errors.length===s)&&t.set(o.value,r)}return t}parseExpr(){const n=this.peek();if(n.kind==="string")return this.consume(),n.unterminated&&this.errors.push(`Unterminated string literal at line ${n.line}:${n.col}`),{kind:"literal",value:n.value};if(n.kind==="unknown")return this.consume(),this.errors.push(`Unexpected character "${n.value}" at line ${n.line}:${n.col}`),null;if(n.kind==="number"){this.consume();const t=Number(n.value);return Number.isFinite(t)?{kind:"literal",value:t}:(this.errors.push(`Invalid number "${n.value}" at line ${n.line}`),{kind:"literal",value:0})}return n.kind==="lbracket"?this.parseArray():n.kind==="lbrace"?this.parseObject():n.kind==="ident"?(this.consume(),n.value==="true"?{kind:"literal",value:!0}:n.value==="false"?{kind:"literal",value:!1}:n.value==="null"?{kind:"literal",value:null}:this.peek().kind==="lparen"?this.parseCall(n.value,n.line):{kind:"ref",name:n.value,line:n.line}):(this.errors.push(`Unexpected token "${n.value||n.kind}" at line ${n.line}:${n.col}`),null)}parseCall(n,t){this.consume();const s=[];for(this.skipNewlines();this.peek().kind!=="rparen"&&this.peek().kind!=="eof";){let o;this.peek().kind==="ident"&&(this.peek(1).kind==="colon"||this.peek(1).kind==="equals")&&(o=this.consume().value,this.consume(),this.skipNewlines());const a=this.parseExpr();if(a)s.push(o!==void 0?{name:o,expr:a}:{expr:a});else for(;this.peek().kind!=="comma"&&this.peek().kind!=="rparen"&&this.peek().kind!=="eof";)this.consume();if(this.skipNewlines(),this.peek().kind==="comma")this.consume(),this.skipNewlines();else break}return this.skipNewlines(),this.peek().kind==="rparen"?this.consume():this.errors.push(`Unclosed "(" for ${n} starting at line ${t}`),{kind:"call",name:n,args:s,line:t}}parseArray(){const n=this.consume(),t=[];for(this.skipNewlines();this.peek().kind!=="rbracket"&&this.peek().kind!=="eof";){const s=this.parseExpr();if(s)t.push(s);else for(;this.peek().kind!=="comma"&&this.peek().kind!=="rbracket"&&this.peek().kind!=="eof";)this.consume();if(this.skipNewlines(),this.peek().kind==="comma")this.consume(),this.skipNewlines();else break}return this.skipNewlines(),this.peek().kind==="rbracket"?this.consume():this.errors.push(`Unclosed "[" starting at line ${n.line}:${n.col}`),{kind:"array",items:t}}parseObject(){const n=this.consume(),t=[];for(this.skipNewlines();this.peek().kind!=="rbrace"&&this.peek().kind!=="eof";){const s=this.peek();if(s.kind!=="ident"&&s.kind!=="string"){for(this.errors.push(`Expected object key at line ${s.line}:${s.col}`);this.peek().kind!=="comma"&&this.peek().kind!=="rbrace"&&this.peek().kind!=="eof";)this.consume();if(this.peek().kind==="comma"){this.consume(),this.skipNewlines();continue}break}const o=this.consume().value;if(this.skipNewlines(),this.peek().kind!=="colon"){for(this.errors.push(`Expected ":" after object key "${o}" at line ${s.line}:${s.col}`);this.peek().kind!=="comma"&&this.peek().kind!=="rbrace"&&this.peek().kind!=="eof";)this.consume();if(this.peek().kind==="comma"){this.consume(),this.skipNewlines();continue}break}this.consume(),this.skipNewlines();const a=this.parseExpr();if(a&&t.push([o,a]),this.skipNewlines(),this.peek().kind==="comma")this.consume(),this.skipNewlines();else break}return this.skipNewlines(),this.peek().kind==="rbrace"?this.consume():this.errors.push(`Unclosed "{" starting at line ${n.line}:${n.col}`),{kind:"object",entries:t}}}function ve(e,n,t,s,o,a,r=!1){switch(e.kind){case"literal":return e.value;case"ref":{if(t.has(e.name))return o.push(`Circular variable reference "${e.name}" at line ${e.line}`),null;const c=n.get(e.name);if(!c)return e.name==="undefined"||e.name==="None"||r||o.push(`Undefined name: ${e.name}`),null;s.add(e.name),t.add(e.name);const l=ve(c,n,t,s,o,a,r);return t.delete(e.name),l}case"array":return e.items.map(c=>ve(c,n,t,s,o,a,r));case"object":{const c={};for(const[l,u]of e.entries)c[l]=ve(u,n,t,s,o,a,r);return c}case"call":{const c=[];let l=0;for(const u of e.args){const p=ve(u.expr,n,t,s,o,a,r);if(u.name===void 0){for(;c.length<l;)c.push(null);c[l]=p,l+=1}else{const d=$s(e.name,u.name);if(d>=0){for(;c.length<=d;)c.push(null);c[d]=p}}}return Gt.has(e.name)||a.push(`Unknown component "${e.name}" at line ${e.line}`),{type:"element",typeName:e.name,args:c}}}}function qe(e){switch(e.typeName){case"Stack":case"Row":return Array.isArray(e.args[0])&&e.args[0].some(n=>te(n)&&qe(n));case"Card":case"Details":return typeof e.args[0]=="string"&&e.args[0].trim().length>0||Array.isArray(e.args[1])&&e.args[1].some(n=>te(n)&&qe(n));case"Tabs":return Array.isArray(e.args[0])&&e.args[0].some(n=>te(n)&&n.typeName==="Tab");case"BarChart":case"LineChart":return Array.isArray(e.args[1])&&e.args[1].some(n=>te(n)&&n.typeName==="Series");default:return Gt.has(e.typeName)}}function Is(e,n){const t=!!(n!=null&&n.streaming),s=e.trim();if(!s)return t?{kind:"streaming",root:null}:{kind:"invalid",errors:["The UI block is empty"]};const{tokens:o}=Ss(s),a=new As(o),r=a.parseProgram(t);if(!t&&a.errors.length>0)return{kind:"invalid",errors:a.errors};const c=r.get("root");if(!c)return t?{kind:"streaming",root:null}:{kind:"invalid",errors:["The block needs root = Stack([...])"]};const l=[],u=[],h=ve(c,r,new Set(["root"]),new Set(["root"]),l,u,t);return!t&&l.length>0?{kind:"invalid",errors:l}:!te(h)||h.typeName!=="Stack"?t?{kind:"streaming",root:null}:{kind:"invalid",errors:["The root statement must be root = Stack([...])"]}:t?{kind:"streaming",root:qe(h)?h:null}:{kind:"ready",root:h,dropped:u}}const Es=new Set(["neutral","info","success","warning","error"]);function rt(e,n="neutral"){return typeof e=="string"&&Es.has(e)?e:n}function R(e,n=""){return typeof e=="string"?e:typeof e=="number"||typeof e=="boolean"?String(e):n}function _(e){if(typeof e=="string")return e;if(typeof e=="number"||typeof e=="boolean")return String(e)}function V(e){return typeof e=="number"&&Number.isFinite(e)?e:void 0}function Ee(e,n=!1){return typeof e=="boolean"?e:n}function G(e){return Array.isArray(e)?e.filter(te):[]}function lt(e){return Array.isArray(e)?e.map(n=>R(n)):[]}function ct(e){return typeof e=="object"&&e!==null&&!Array.isArray(e)&&!te(e)?e:null}const Ls=`
:root[data-theme='dark'] .oc-ui-block {
  --oc-series-1: var(--accent, #2db4ab);
  --oc-series-2: #60a5fa;
  --oc-series-3: #a78bfa;
  --oc-series-4: #f472b6;
  --oc-series-5: #a3e635;
  --oc-series-6: #fbbf24;
  --oc-tile-bg: rgba(255, 255, 255, 0.03);
  --oc-tile-inset-bg: rgba(255, 255, 255, 0.045);
  --oc-track-bg: rgba(255, 255, 255, 0.07);
}
:root[data-theme='light'] .oc-ui-block,
.oc-ui-block {
  --oc-series-1: var(--accent, #0f7e77);
  --oc-series-2: #2563eb;
  --oc-series-3: #7c3aed;
  --oc-series-4: #db2777;
  --oc-series-5: #65a30d;
  --oc-series-6: #d97706;
  --oc-tile-bg: rgba(20, 23, 28, 0.035);
  --oc-tile-inset-bg: rgba(20, 23, 28, 0.055);
  --oc-track-bg: rgba(20, 23, 28, 0.08);
  --status-success: var(--ok, #17874f);
  --status-warning: var(--warn, #b87409);
  --status-error: var(--danger, #c7323b);
  --status-info: #3b82f6;
}
.oc-ui-block {
  margin: 10px 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.oc-ui-stack {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.oc-ui-row {
  display: flex;
  flex-wrap: wrap;
  align-items: stretch;
  gap: 12px;
}
.oc-ui-row > .oc-box,
.oc-ui-row > .oc-ui-barchart,
.oc-ui-row > .oc-ui-linechart,
.oc-ui-row > .oc-ui-kv,
.oc-ui-row > .oc-ui-progress,
.oc-ui-row > .oc-ui-choice,
.oc-ui-row > .oc-ui-input-wrap,
.oc-ui-row > .oc-ui-slider,
.oc-ui-row > .oc-ui-date {
  min-width: 12rem;
  flex: 1 1 12rem;
}
.oc-ui-stat-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(10.5rem, 1fr));
  gap: 10px;
}
.oc-ui-stat-grid > .oc-ui-stat {
  width: 100%;
  min-width: 0;
  overflow: hidden;
}
.oc-box {
  box-sizing: border-box;
  padding: 11px 14px;
  border-radius: 12px;
  background: var(--oc-tile-bg);
  border: 1px solid var(--border-subtle);
}
.oc-box .oc-box {
  background: var(--oc-tile-inset-bg);
}
.oc-ui-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.oc-ui-card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}
.oc-ui-card-title {
  min-width: 0;
  flex: 1;
  font-weight: 600;
  font-size: 14px;
  color: var(--text-primary);
}
.oc-ui-card-title .md-root {
  gap: 0;
}
.oc-ui-card-badges {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 4px;
  flex-shrink: 0;
}
.oc-ui-answered-card {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 9px 13px;
}
.oc-ui-answered-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.oc-ui-answered-title {
  min-width: 0;
  flex: 1 1 auto;
  font-weight: 500;
  font-size: 13.5px;
  color: var(--text-primary);
}
.oc-ui-answered-title .md-root {
  gap: 0;
}
.oc-ui-answered-pick {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 13px;
  font-weight: 500;
  color: var(--accent);
}
.oc-ui-answered-check {
  color: var(--status-success);
  flex-shrink: 0;
}
.oc-ui-answered-note {
  padding-left: 22px;
  font-size: 12px;
  color: var(--text-secondary);
}
.oc-ui-change-btn {
  border: none;
  background: transparent;
  color: var(--text-muted);
  font-size: 12px;
  font-weight: 500;
  padding: 2px 6px;
  border-radius: var(--radius-xs, 4px);
  cursor: pointer;
}
.oc-ui-change-btn:hover {
  color: var(--text-primary);
  background: var(--bg-hover);
}
.oc-ui-btn-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.oc-ui-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: fit-content;
  padding: 6px 12px;
  border-radius: var(--radius-sm, 6px);
  border: 1px solid var(--border-default);
  background: var(--bg-surface);
  color: var(--text-primary);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background var(--transition-fast, 130ms ease), border-color var(--transition-fast, 130ms ease), color var(--transition-fast, 130ms ease);
}
.oc-ui-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  border-color: var(--border-strong);
}
.oc-ui-btn:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}
.oc-ui-btn.is-primary,
.oc-ui-btn.is-chosen {
  background: var(--accent-soft);
  border-color: color-mix(in srgb, var(--accent) 45%, transparent);
  color: var(--accent);
  font-weight: 600;
}
.oc-ui-btn.is-solid {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-ink, #fff);
  font-weight: 600;
}
.oc-ui-btn.is-solid:hover:not(:disabled) {
  background: var(--accent-hover);
}
.oc-ui-btn-ghost {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  border: none;
  background: transparent;
  color: var(--text-muted);
  font-size: 12.5px;
  font-weight: 500;
  padding: 5px 8px;
  border-radius: var(--radius-sm, 6px);
  cursor: pointer;
}
.oc-ui-btn-ghost:hover:not(:disabled) {
  color: var(--text-primary);
  background: var(--bg-hover);
}
.oc-ui-btn-ghost:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.oc-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  width: fit-content;
  max-width: 100%;
  box-sizing: border-box;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--oc-tile-inset-bg);
  color: var(--text-secondary);
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1.45;
  white-space: nowrap;
}
.oc-badge[data-tone='info'] {
  background: rgba(59, 130, 246, 0.14);
  color: #60a5fa;
}
:root[data-theme='light'] .oc-badge[data-tone='info'] {
  color: #2563eb;
}
.oc-badge[data-tone='success'] {
  background: var(--ok-soft);
  color: var(--ok);
}
.oc-badge[data-tone='warning'] {
  background: var(--warn-soft);
  color: var(--warn);
}
.oc-badge[data-tone='error'] {
  background: var(--danger-soft);
  color: var(--danger);
}
.oc-ui-tabs {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.oc-ui-tab-strip {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  padding: 3px;
  border-radius: 9px;
  background: var(--oc-tile-bg);
  border: 1px solid var(--border-subtle);
  align-self: flex-start;
  max-width: 100%;
  overflow-x: auto;
}
.oc-ui-tab-btn {
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12.5px;
  font-weight: 500;
  padding: 4px 10px;
  border-radius: 6px;
  cursor: pointer;
  white-space: nowrap;
  transition: background var(--transition-fast, 130ms ease), color var(--transition-fast, 130ms ease);
}
.oc-ui-tab-btn:hover {
  color: var(--text-primary);
}
.oc-ui-tab-btn.active {
  background: var(--bg-surface);
  color: var(--text-primary);
  box-shadow: var(--shadow-sm);
}
.oc-ui-tab-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.oc-ui-details {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.oc-ui-details > summary {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  width: fit-content;
  cursor: pointer;
  list-style: none;
  font-size: 13.5px;
  font-weight: 500;
  color: var(--text-secondary);
}
.oc-ui-details > summary::-webkit-details-marker {
  display: none;
}
.oc-ui-details > summary:hover {
  color: var(--text-primary);
}
.oc-ui-details-chevron {
  transition: transform 150ms ease;
  flex-shrink: 0;
}
.oc-ui-details[open] > summary .oc-ui-details-chevron {
  transform: rotate(90deg);
}
.oc-ui-details-body {
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.oc-ui-callout {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  font-size: 13.5px;
  padding: 2px 4px;
}
.oc-ui-callout[data-banner='true'] {
  padding: 10px 13px;
  border-radius: 11px;
}
.oc-ui-callout[data-tone='warning'] {
  background: var(--warn-soft);
}
.oc-ui-callout[data-tone='error'] {
  background: var(--danger-soft);
}
.oc-ui-callout-icon {
  margin-top: 2px;
  flex-shrink: 0;
}
.oc-ui-callout[data-tone='neutral'] .oc-ui-callout-icon { color: var(--text-muted); }
.oc-ui-callout[data-tone='info'] .oc-ui-callout-icon { color: #60a5fa; }
.oc-ui-callout[data-tone='success'] .oc-ui-callout-icon { color: var(--ok); }
.oc-ui-callout[data-tone='warning'] .oc-ui-callout-icon,
.oc-ui-callout[data-tone='warning'] .oc-ui-callout-title { color: var(--warn); }
.oc-ui-callout[data-tone='error'] .oc-ui-callout-icon,
.oc-ui-callout[data-tone='error'] .oc-ui-callout-title { color: var(--danger); }
.oc-ui-callout-body {
  min-width: 0;
  flex: 1;
}
.oc-ui-callout-title {
  font-weight: 600;
  margin-bottom: 2px;
}
.oc-ui-kv {
  margin: 0;
  display: grid;
  max-width: 34rem;
  grid-template-columns: fit-content(55%) minmax(0, 1fr);
  row-gap: 4px;
}
.oc-ui-kv-term {
  display: flex;
  min-width: 0;
  align-items: baseline;
  gap: 10px;
  color: var(--text-secondary);
  font-size: 13px;
}
.oc-ui-kv-val {
  margin: 0;
  display: flex;
  min-width: 0;
  align-items: baseline;
  font-size: 13px;
}
.oc-ui-kv-leader {
  min-width: 14px;
  flex: 1;
  border-bottom: 1px dotted var(--border-default);
}
.oc-ui-kv-text {
  padding-left: 10px;
  text-align: right;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
  color: var(--text-primary);
  font-weight: 500;
}
.oc-table-wrap {
  width: 100%;
  overflow-x: auto;
  border-radius: 10px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
}
.oc-table-wrap[data-in-card='true'] {
  border: none;
  background: transparent;
  border-radius: 0;
}
.oc-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}
.oc-table th,
.oc-table td {
  padding: 7px 10px;
  text-align: left;
  border-bottom: 1px solid var(--border-subtle);
}
.oc-table th {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
  background: var(--oc-tile-bg);
}
.oc-table-wrap[data-in-card='true'] th {
  background: transparent;
}
.oc-table-wrap[data-in-card='true'] tr > *:first-child {
  padding-left: 0;
}
.oc-table-wrap[data-in-card='true'] tr > *:last-child {
  padding-right: 0;
}
.oc-table tbody tr:last-child td {
  border-bottom: none;
}
.oc-table td.is-num,
.oc-table th.is-num {
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.oc-ui-stat {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  width: fit-content;
  max-width: 100%;
  min-width: 10rem;
  overflow: hidden;
}
.oc-ui-stat-label {
  font-size: 12px;
  color: var(--text-muted);
  max-width: 100%;
  overflow-wrap: break-word;
}
.oc-ui-stat-value {
  font-size: 26px;
  font-weight: 650;
  line-height: 1.15;
  letter-spacing: -0.015em;
  font-variant-numeric: tabular-nums;
  color: var(--text-primary);
  max-width: 100%;
  overflow-wrap: break-word;
}
.oc-ui-stat > .oc-badge {
  align-items: flex-start;
  max-width: 100%;
  padding: 3px 8px;
  border-radius: 7px;
  line-height: 1.35;
  white-space: normal;
  overflow-wrap: anywhere;
}
.oc-ui-stat > .oc-badge > svg {
  flex-shrink: 0;
  margin-top: 2px;
}
.oc-ui-progress {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.oc-ui-progress-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  font-size: 13px;
}
.oc-ui-progress-meta {
  display: inline-flex;
  align-items: baseline;
  gap: 8px;
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}
.oc-ui-progress-count {
  font-size: 12px;
  color: var(--text-muted);
}
.oc-ui-progress-pct {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-weight: 600;
}
.oc-ui-progress-pct.is-done {
  color: var(--status-success);
}
.oc-track {
  width: 100%;
  background: var(--oc-track-bg);
  border-radius: 999px;
  overflow: hidden;
}
.oc-ui-progress-track {
  height: 8px;
}
.oc-ui-progress-fill {
  height: 100%;
  border-radius: 999px;
  transition: width 240ms ease;
}
.oc-ui-steps {
  padding: 3px 0 0 3px;
}
.oc-ui-steps-col {
  display: flex;
  flex-direction: column;
}
.oc-ui-step-col-item {
  display: flex;
  gap: 10px;
}
.oc-ui-step-rail {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding-top: 2px;
}
.oc-ui-step-line-v {
  width: 2px;
  min-height: 14px;
  flex: 1;
  margin: 4px 0;
  border-radius: 999px;
  background: var(--border-default);
}
.oc-ui-step-line-v.is-done,
.oc-ui-step-line-h.is-done {
  background: var(--status-success);
}
.oc-ui-step-col-body {
  min-width: 0;
  flex: 1;
  padding-bottom: 12px;
}
.oc-ui-step-col-item:last-child .oc-ui-step-col-body {
  padding-bottom: 0;
}
.oc-ui-steps-row {
  display: grid;
}
.oc-ui-step-row-item {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.oc-ui-step-row-top {
  display: flex;
  align-items: center;
}
.oc-ui-step-line-h {
  height: 2px;
  flex: 1;
  margin: 0 6px;
  border-radius: 999px;
  background: var(--border-default);
}
.oc-ui-step-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border-radius: 999px;
  flex-shrink: 0;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.oc-ui-step-mark.is-done {
  background: var(--status-success);
  color: #0b1310;
}
.oc-ui-step-mark.is-blocked {
  background: var(--status-error);
  color: #fff;
  font-weight: 700;
}
.oc-ui-step-mark.is-current {
  background: var(--accent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 24%, transparent);
}
.oc-ui-step-mark-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--bg-canvas);
}
.oc-ui-step-mark.is-static {
  border: 1.5px solid var(--border-strong);
  color: var(--text-primary);
}
.oc-ui-step-mark.is-todo {
  border: 1.5px solid var(--border-default);
  color: var(--text-muted);
}
.oc-ui-step-title {
  font-weight: 500;
  font-size: 13.5px;
}
.oc-ui-step-title.is-current { color: var(--accent); }
.oc-ui-step-title.is-blocked { color: var(--status-error); }
.oc-ui-step-title.is-todo { color: var(--text-muted); }
.oc-ui-step-desc {
  font-size: 12.5px;
  color: var(--text-secondary);
}
.oc-ui-barchart {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.oc-ui-chart-summary {
  display: flex;
  align-items: flex-start;
  gap: 20px;
}
.oc-ui-chart-stat {
  display: flex;
  flex-direction: column;
}
.oc-ui-chart-stat-label {
  font-size: 12px;
  color: var(--text-muted);
}
.oc-ui-chart-stat-val {
  font-size: 20px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
}
.oc-ui-chart-unit {
  font-size: 12px;
  font-weight: 400;
  color: var(--text-muted);
}
.oc-ui-chart-legend {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 14px;
  font-size: 12px;
  color: var(--text-secondary);
}
.oc-ui-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: none;
  background: transparent;
  color: inherit;
  padding: 0;
  cursor: pointer;
  font-size: inherit;
}
.oc-ui-legend-item.is-dim {
  opacity: 0.38;
}
.oc-ui-legend-item.is-active {
  color: var(--text-primary);
}
.oc-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 999px;
  flex-shrink: 0;
}
.oc-ui-bar-list {
  display: flex;
  flex-direction: column;
  gap: 11px;
}
.oc-ui-bar-row {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.oc-ui-bar-meta {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  font-size: 12.5px;
}
.oc-ui-bar-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-secondary);
}
.oc-ui-bar-label.is-top {
  font-weight: 600;
  color: var(--text-primary);
}
.oc-ui-bar-vals {
  display: inline-flex;
  align-items: baseline;
  gap: 10px;
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
}
.oc-ui-bar-share {
  min-width: 2.5em;
  text-align: right;
  color: var(--text-muted);
}
.oc-ui-bar-track {
  height: 6px;
}
.oc-ui-bar-fill {
  height: 100%;
  border-radius: 999px;
  transition: filter 150ms ease;
}
.oc-ui-bar-row:hover .oc-ui-bar-fill {
  filter: brightness(1.18);
}
.oc-ui-linechart {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.oc-ui-line-headline {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 8px;
}
.oc-ui-line-latest {
  font-size: 24px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
}
.oc-ui-line-change {
  font-size: 12.5px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}
.oc-ui-line-grid {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  column-gap: 8px;
  row-gap: 6px;
  padding-top: 8px;
}
.oc-ui-y-axis {
  position: relative;
  height: 140px;
  font-size: 11.5px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}
.oc-ui-y-tick-sizer {
  display: block;
  white-space: nowrap;
  opacity: 0;
  line-height: 1;
}
.oc-ui-y-tick {
  position: absolute;
  right: 0;
  transform: translateY(-50%);
  white-space: nowrap;
  line-height: 1;
}
.oc-ui-plot {
  position: relative;
  height: 140px;
  touch-action: pan-y;
}
.oc-ui-plot-svg {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  overflow: visible;
}
.oc-ui-plot-dot {
  position: absolute;
  border-radius: 999px;
  transform: translate(-50%, -50%);
  pointer-events: none;
}
.oc-ui-plot-end-label {
  position: absolute;
  pointer-events: none;
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.oc-ui-tooltip {
  position: absolute;
  top: 0;
  z-index: 10;
  pointer-events: none;
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 6px 9px;
  border-radius: 8px;
  border: 1px solid var(--border-default);
  background: var(--bg-elevated);
  box-shadow: var(--shadow-md);
  font-size: 12px;
  width: max-content;
}
.oc-ui-x-axis {
  position: relative;
  height: 16px;
  font-size: 11.5px;
  color: var(--text-muted);
}
.oc-ui-x-tick {
  position: absolute;
  top: 0;
  white-space: nowrap;
}
.oc-ui-choice {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.oc-ui-field-label {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--text-primary);
}
.oc-ui-choice-list {
  display: flex;
  flex-direction: column;
}
.oc-ui-choice-opt {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 5px 6px;
  cursor: pointer;
}
.oc-ui-choice-opt.is-disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.oc-ui-choice-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--text-secondary);
}
.oc-ui-choice-row.is-selected {
  color: var(--text-primary);
  font-weight: 500;
}
.oc-ui-choice-desc {
  padding-left: 22px;
  font-size: 11.5px;
  color: var(--text-muted);
}
.oc-ui-input-wrap,
.oc-ui-slider,
.oc-ui-date {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.oc-ui-slider {
  max-width: 28rem;
}
.oc-ui-slider-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  font-size: 12.5px;
}
.oc-ui-slider-val {
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.oc-ui-slider-range {
  width: 100%;
  accent-color: var(--accent);
  cursor: pointer;
}
.oc-ui-slider-bounds {
  display: flex;
  justify-content: space-between;
  font-size: 11px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}
.oc-ui-footer-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 24px;
  font-size: 12.5px;
  color: var(--text-muted);
}
.oc-ui-sent-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--status-success);
  font-weight: 500;
}
.oc-ui-streaming {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  width: fit-content;
  padding: 10px 14px;
  border-radius: 12px;
  background: var(--oc-tile-bg);
  border: 1px solid var(--border-subtle);
  color: var(--text-muted);
  font-size: 13px;
}
.oc-ui-streaming-footer {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 2px 0;
  color: var(--text-muted);
  font-size: 12px;
}
.oc-ui-invalid {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: var(--radius-md, 10px);
  border: 1px solid color-mix(in srgb, var(--danger) 35%, transparent);
  background: var(--danger-soft);
  font-size: 12.5px;
}
.oc-ui-invalid-title {
  color: var(--danger);
  font-weight: 600;
}
.oc-ui-invalid-list {
  margin: 0;
  padding-left: 18px;
  color: var(--text-secondary);
}
.oc-ui-invalid-source summary {
  cursor: pointer;
  color: var(--text-secondary);
  font-weight: 500;
}
.oc-ui-invalid-source pre {
  margin: 6px 0 0;
  padding: 8px 10px;
  border-radius: var(--radius-sm, 6px);
  background: var(--bg-code);
  overflow-x: auto;
  font-size: 12px;
}
`;function qt(){if(typeof document>"u"||document.querySelector("style[data-oc-visual-kit]"))return;const e=document.createElement("style");e.dataset.ocVisualKit="",e.textContent=Ls,document.head.append(e)}const Ts=new Intl.NumberFormat("en-US",{maximumFractionDigits:20});function H(e){return Ts.format(e).replace(/,/g," ")}function Ce(e){return e==="$"||e==="£"||e==="€"}function ut(e){return e?/^[%°]/.test(e)?e:` ${e}`:""}function ce(e,n){return Ce(n)?`${n}${H(e)}`:`${H(e)}${ut(n)}`}function _s(e){return typeof e=="number"&&Number.isFinite(e)?H(e):String(e)}const Rs=12;function Ye(e,n){if(!Number.isFinite(e)||!Number.isFinite(n))return[0,1];const t=(n-e||Math.abs(n)||1)/4,s=10**Math.floor(Math.log10(t)),o=t/s,a=(o<=1?1:o<=2?2:o<=5?5:10)*s,r=Math.floor(e/a)*a,c=Math.max(Math.ceil(n/a)*a,r+a);if(![a,r,c].every(Number.isFinite))return e===n?[e]:[e,n];const l=Math.max(0,-Math.floor(Math.log10(a))),u=d=>Number(l<=20?d.toFixed(l):d.toPrecision(12)),p=[];for(let d=0;r+d*a<=c+a/2&&p.length<Rs;d+=1)p.push(u(r+d*a));return p}function Yt(e,n,t=1,s){const o=t>0?t:1,a=s!==void 0&&Number.isFinite(s)?s:e+(n-e)/2,r=Math.floor((n-e)/o),c=Math.min(r,Math.max(0,Math.round((a-e)/o)));return Number((e+c*o).toFixed(10))}function F(e){return`var(--oc-series-${e%6+1})`}function Xe(e){switch(e.typeName){case"Stack":case"Row":return G(e.args[0]);case"Card":case"Tab":case"Details":return G(e.args[1]);case"Tabs":return G(e.args[0]);default:return[]}}function Xt(e){const n=R(e.args[0]);if(!n)return null;switch(e.typeName){case"Choice":{const t=_(e.args[2])||n;return{name:n,label:t}}case"Input":{const t=_(e.args[1])||n;return{name:n,label:t}}case"DateInput":{const t=_(e.args[1])||n,s=Ee(e.args[2],!1),o=_(e.args[3]);let a;if(o){const r=o.slice(0,10);a=s?`${r}T${o.slice(11,16)||"09:00"}`:r}return{name:n,label:t,initial:a}}case"Slider":{const t=V(e.args[1])??0,s=V(e.args[2])??100,o=_(e.args[3])||n,a=V(e.args[4])??1,r=V(e.args[5]);return{name:n,label:o,initial:String(Yt(t,s,a,r))}}default:return null}}function Le(e,n,t=""){const s=e.typeName==="Card"?R(e.args[0]):t;n(e,s);for(const o of Xe(e))Le(o,n,s)}function Ms(e){const n=[];return Le(e,t=>{const s=Xt(t);s&&!n.some(o=>o.name===s.name)&&n.push(s)}),n}function zs(e){const n=new Map;return Le(e,t=>{if(t.typeName==="Card"){const s=R(t.args[0]);s&&n.set(s,(n.get(s)??0)+1)}}),new Set([...n.entries()].filter(([,t])=>t===1).map(([t])=>t))}function dt(e,n,t){return e.has(n)?n:t??""}function Os(e,n){const t=[];let s=!1;return Le(e,(o,a)=>{if(Xt(o)&&(s=!0),o.typeName==="Button"){const r=_(o.args[2]),c=dt(n,a,r);t.includes(c)||t.push(c)}}),!s&&t.length===1?t[0]:null}function Bs(e,n){const t=[];return Le(e,(s,o)=>{if(s.typeName==="Button"){const a=_(s.args[2]),r=dt(n,o,a);t.includes(r)||t.push(r)}}),t}const se=L.createContext({values:{},setValue:()=>{},press:()=>{},disabled:!0,chosen:new Map,notes:new Map,setNote:()=>{},answerWithNote:()=>{},reopen:()=>{},uniqueTitles:new Set,interactive:!1}),Te=L.createContext(!1),Jt=L.createContext(""),Je=L.createContext(void 0),Ke=L.createContext(null);function Ps(e){const n=new Map,t=(s,o)=>{if(Array.isArray(s)){s.forEach((a,r)=>t(a,`${o}.${r}`));return}te(s)&&(s.typeName==="Details"&&n.set(s,o),s.args.forEach((a,r)=>t(a,`${o}.${r}`)))};return t(e,"0"),n}const Qe=L.createContext(null);function fe({markdown:e}){const n=k.useContext(Je);return e?i.jsx(nn,{content:e,compact:!0,onOpenFile:n}):null}function $e({nodes:e,skip:n=0,cardNoteTrailing:t}){const s=e.slice(n),o=[];for(const r of s){const c=o[o.length-1];c&&r.typeName==="Button"&&c[0].typeName==="Button"?c.push(r):o.push([r])}let a=!1;return i.jsx(i.Fragment,{children:o.map((r,c)=>{const l=r[0].typeName==="Button",u=l&&!o.slice(c+1).some(h=>h[0].typeName==="Button"),p=!!(t&&u&&!a);if(p&&(a=!0),r.length>1||l)return i.jsxs("div",{className:"oc-ui-btn-row",children:[r.map((h,f)=>i.jsx(ue,{node:h},f)),p?t:null]},c);const d=r[0];if(d.typeName==="Row"&&t&&!a){const h=Xe(d).some(m=>m.typeName==="Button"),f=o.slice(c+1).some(m=>m[0].typeName==="Button"||m[0].typeName==="Row"&&Xe(m[0]).some(x=>x.typeName==="Button"));if(h&&!f)return a=!0,i.jsx(Qe.Provider,{value:{trailing:t},children:i.jsx(ue,{node:d})},c)}return i.jsx(ue,{node:d},c)})})}function Ds({node:e}){const n=G(e.args[0]);return i.jsx("div",{className:"oc-ui-stack",children:i.jsx($e,{nodes:n})})}function Us({node:e}){const n=G(e.args[0]),t=k.useContext(Qe);if(n.length===0)return null;const s=n.every(o=>o.typeName==="Stat");return i.jsxs("div",{className:s?"oc-ui-stat-grid":"oc-ui-row",children:[i.jsx(Qe.Provider,{value:null,children:n.map((o,a)=>i.jsx(ue,{node:o},a))}),t==null?void 0:t.trailing]})}function Ws({node:e}){const n=R(e.args[0]),t=G(e.args[1]),s=k.useContext(se),o=s.interactive?Os(e,s.uniqueTitles):null,a=o!==null?s.notes.get(o)??"":"",[r,c]=k.useState(a!=="");if(o!==null&&s.chosen.has(o)){const d=s.chosen.get(o)??null,h=a.trim();return i.jsxs("div",{className:"oc-box oc-ui-answered-card",children:[i.jsxs("div",{className:"oc-ui-answered-row",children:[i.jsx("div",{className:"oc-ui-answered-title",children:i.jsx(fe,{markdown:n||o})}),i.jsxs("span",{className:"oc-ui-answered-pick",children:[i.jsx(it,{size:15,className:"oc-ui-answered-check"}),i.jsx("span",{children:d??"Note"})]}),!s.disabled&&i.jsx("button",{type:"button",className:"oc-ui-change-btn",onClick:()=>s.reopen(o),children:"Change"})]}),h?i.jsx("div",{className:"oc-ui-answered-note",children:h}):null]})}let l=0;if(n)for(const d of t)if(d.typeName==="Badge")l+=1;else break;const u=o!==null&&!s.disabled,p=u?r?i.jsx("button",{type:"button",className:"oc-ui-btn-ghost",disabled:!a.trim(),onClick:()=>s.answerWithNote(o),children:"Answer with note only"}):i.jsx("button",{type:"button",className:"oc-ui-btn-ghost","aria-label":"Add a note",title:"Add a note",onClick:()=>c(!0),children:i.jsx(dn,{size:15})}):null;return i.jsxs("div",{className:"oc-box oc-ui-card",children:[n?i.jsxs("div",{className:"oc-ui-card-head",children:[i.jsx("div",{className:"oc-ui-card-title",children:i.jsx(fe,{markdown:n})}),l>0?i.jsx("div",{className:"oc-ui-card-badges",children:t.slice(0,l).map((d,h)=>i.jsx(ue,{node:d},h))}):null]}):null,i.jsx(Te.Provider,{value:!0,children:i.jsxs(Jt.Provider,{value:n,children:[i.jsx($e,{nodes:t,skip:l,cardNoteTrailing:p}),u&&r?i.jsx("textarea",{className:"field-input",rows:2,value:a,placeholder:"Add an optional note...","aria-label":"Decision note",onChange:d=>s.setNote(o,d.target.value)}):null]})})]})}function Fs({node:e}){const n=G(e.args[0]).filter(c=>c.typeName==="Tab"),[t,s]=k.useState(0);if(n.length===0)return null;const o=t<n.length?t:0,a=n[o],r=G(a.args[1]);return i.jsxs("div",{className:"oc-ui-tabs",children:[i.jsx("div",{className:"oc-ui-tab-strip",role:"tablist",children:n.map((c,l)=>{const u=R(c.args[0],`Tab ${l+1}`),p=l===o;return i.jsx("button",{type:"button",role:"tab","aria-selected":p,className:`oc-ui-tab-btn${p?" active":""}`,onClick:()=>s(l),children:u},l)})}),i.jsx("div",{className:"oc-box oc-ui-tab-panel",role:"tabpanel",children:i.jsx(Te.Provider,{value:!0,children:i.jsx($e,{nodes:r})})})]})}function Hs({node:e}){const n=k.useContext(Ke),t=R(e.args[0]),s=G(e.args[1]),o=n?`${n.prefix}:details:${n.detailsPaths.get(e)??t}`:"",[a,r]=Ft(n==null?void 0:n.sessionId,o);return s.length===0?null:n?i.jsxs("details",{className:"oc-ui-details",open:a,onToggle:c=>r(c.currentTarget.open),children:[i.jsxs("summary",{children:[i.jsx(Ge,{size:15,className:"oc-ui-details-chevron"}),i.jsx("span",{children:t})]}),i.jsx("div",{className:"oc-ui-details-body",children:i.jsx($e,{nodes:s})})]}):i.jsxs("details",{className:"oc-ui-details",children:[i.jsxs("summary",{children:[i.jsx(Ge,{size:15,className:"oc-ui-details-chevron"}),i.jsx("span",{children:t})]}),i.jsx("div",{className:"oc-ui-details-body",children:i.jsx($e,{nodes:s})})]})}function Zs({node:e}){const n=R(e.args[0]);return i.jsx(fe,{markdown:n})}function Vs({node:e}){const n=R(e.args[0]),t=rt(e.args[1],"neutral");return n?i.jsx("span",{className:"oc-badge","data-tone":t!=="neutral"?t:void 0,children:n}):null}function Gs({node:e}){const n=R(e.args[0]),t=rt(e.args[1],"neutral"),s=_(e.args[2]),o=t==="warning"||t==="error",a=t==="error"?un:t==="warning"?zt:t==="success"?it:Ot;return i.jsxs("div",{className:"oc-ui-callout","data-tone":t,"data-banner":o?"true":void 0,children:[i.jsx(a,{size:16,className:"oc-ui-callout-icon"}),i.jsxs("div",{className:"oc-ui-callout-body",children:[s?i.jsx("div",{className:"oc-ui-callout-title",children:s}):null,i.jsx(fe,{markdown:n})]})]})}function qs({node:e}){const t=(Array.isArray(e.args[0])?e.args[0]:[]).map(s=>ct(s)).filter(s=>s!==null&&"label"in s&&"value"in s);return t.length===0?null:i.jsx("dl",{className:"oc-ui-kv",children:t.map((s,o)=>i.jsxs(L.Fragment,{children:[i.jsxs("dt",{className:"oc-ui-kv-term",children:[i.jsx("span",{children:R(s.label)}),i.jsx("span",{"aria-hidden":!0,className:"oc-ui-kv-leader"})]}),i.jsxs("dd",{className:"oc-ui-kv-val",children:[i.jsx("span",{"aria-hidden":!0,className:"oc-ui-kv-leader"}),i.jsx("span",{className:"oc-ui-kv-text",children:typeof s.value=="number"?_s(s.value):R(s.value)})]})]},o))})}function Ys({node:e}){const n=lt(e.args[0]),t=Array.isArray(e.args[1])?e.args[1]:[],s=k.useContext(Te);if(n.length===0)return null;const o=t.filter(r=>Array.isArray(r)),a=n.map((r,c)=>o.length>0&&o.every(l=>typeof l[c]=="number"));return i.jsx("div",{className:"oc-table-wrap","data-in-card":s?"true":void 0,children:i.jsxs("table",{className:"oc-table",children:[i.jsx("thead",{children:i.jsx("tr",{children:n.map((r,c)=>i.jsx("th",{className:a[c]?"is-num":void 0,children:r},c))})}),i.jsx("tbody",{children:o.map((r,c)=>i.jsx("tr",{children:n.map((l,u)=>{const p=r[u],d=typeof p=="number"?H(p):p==null?"":R(p);return i.jsx("td",{className:a[u]?"is-num":void 0,children:d},u)})},c))})]})})}function Xs({node:e}){const n=R(e.args[0]),t=e.args[1],s=_(e.args[2]),o=rt(e.args[3],"neutral"),a=s?/^\+/.test(s)?"up":/^[-\u2212]/.test(s)?"down":null:null,r=typeof t=="number"?H(t):R(t);return i.jsxs("div",{className:"oc-box oc-ui-stat",children:[i.jsx("span",{className:"oc-ui-stat-label",children:n}),i.jsx("span",{className:"oc-ui-stat-value",children:r}),s?i.jsxs("span",{className:"oc-badge","data-tone":o!=="neutral"?o:void 0,children:[a==="up"?i.jsx(ln,{size:12}):a==="down"?i.jsx(cn,{size:12}):null,i.jsx("span",{children:a?s.slice(1):s})]}):null]})}function Js({node:e}){const n=R(e.args[0]),t=V(e.args[1])??0,s=V(e.args[2]),o=s!==void 0&&s>0?s:100,a=Math.max(0,Math.min(1,t/o)),r=a>=1,c=r?100:Math.max(0,Math.min(99,Math.floor(t*100/o)));return i.jsxs("div",{className:"oc-ui-progress",children:[i.jsxs("div",{className:"oc-ui-progress-head",children:[i.jsx("span",{children:n}),i.jsxs("span",{className:"oc-ui-progress-meta",children:[o!==100?i.jsxs("span",{className:"oc-ui-progress-count",children:[H(t)," / ",H(o)]}):null,i.jsxs("span",{className:`oc-ui-progress-pct${r?" is-done":""}`,children:[r?i.jsx(Ae,{size:13}):null,i.jsxs("span",{children:[c,"%"]})]})]})]}),i.jsx("div",{className:"oc-track oc-ui-progress-track",role:"progressbar","aria-valuenow":t,"aria-valuemax":o,"aria-label":n,children:i.jsx("div",{className:"oc-ui-progress-fill",style:{width:`${a*100}%`,background:r?"var(--status-success)":F(0)}})})]})}function St({status:e,index:n}){return e==="done"?i.jsx("span",{className:"oc-ui-step-mark is-done",children:i.jsx(Ae,{size:11,strokeWidth:2.5})}):e==="blocked"?i.jsx("span",{className:"oc-ui-step-mark is-blocked",children:"!"}):e==="current"?i.jsx("span",{className:"oc-ui-step-mark is-current",children:i.jsx("span",{className:"oc-ui-step-mark-dot"})}):i.jsx("span",{className:`oc-ui-step-mark ${e==="todo"?"is-todo":"is-static"}`,children:n+1})}function Ks({node:e}){const t=(Array.isArray(e.args[0])?e.args[0]:[]).map(l=>ct(l)).filter(l=>l!==null&&typeof l.title=="string").map(l=>{const u=_(l.status),p=u==="done"||u==="current"||u==="todo"||u==="blocked"?u:void 0;return{title:R(l.title),markdown:_(l.markdown),status:p}}),s=_(e.args[1])==="row"?"row":"column",o=k.useRef(null),[a,r]=k.useState(!0);if(k.useLayoutEffect(()=>{const l=o.current;if(!l||s!=="row"||t.length===0)return;const u=()=>{r(l.clientWidth>=t.length*112)};u();const p=new ResizeObserver(u);return p.observe(l),()=>p.disconnect()},[s,t.length]),t.length===0)return null;const c=s==="row"&&a;return i.jsx("div",{ref:o,className:"oc-ui-steps",children:c?i.jsx("div",{className:"oc-ui-steps-row",role:"list",style:{gridTemplateColumns:`repeat(${t.length}, minmax(0, 1fr))`},children:t.map((l,u)=>i.jsxs("div",{className:"oc-ui-step-row-item",role:"listitem",children:[i.jsxs("div",{className:"oc-ui-step-row-top",children:[i.jsx(St,{status:l.status,index:u}),u<t.length-1?i.jsx("span",{className:`oc-ui-step-line-h${l.status==="done"?" is-done":""}`}):null]}),i.jsxs("div",{className:"oc-ui-step-text",children:[i.jsx("div",{className:`oc-ui-step-title${l.status?` is-${l.status}`:""}`,children:l.title}),l.markdown?i.jsx("div",{className:"oc-ui-step-desc",children:i.jsx(fe,{markdown:l.markdown})}):null]})]},u))}):i.jsx("div",{className:"oc-ui-steps-col",role:"list",children:t.map((l,u)=>i.jsxs("div",{className:"oc-ui-step-col-item",role:"listitem",children:[i.jsxs("div",{className:"oc-ui-step-rail",children:[i.jsx(St,{status:l.status,index:u}),u<t.length-1?i.jsx("span",{className:`oc-ui-step-line-v${l.status==="done"?" is-done":""}`}):null]}),i.jsxs("div",{className:"oc-ui-step-col-body",children:[i.jsx("div",{className:`oc-ui-step-title${l.status?` is-${l.status}`:""}`,children:l.title}),l.markdown?i.jsx("div",{className:"oc-ui-step-desc",children:i.jsx(fe,{markdown:l.markdown})}):null]})]},u))})})}function Kt(e){return G(e).filter(n=>n.typeName==="Series").map(n=>({name:R(n.args[0],"Series"),values:Array.isArray(n.args[1])?n.args[1].map(t=>typeof t=="number"&&Number.isFinite(t)?t:null):[]}))}function Qs({node:e}){const n=lt(e.args[0]),t=Kt(e.args[1]),s=_(e.args[2]),o=Ee(e.args[3],!1),a=k.useContext(Te),r=t.flatMap(j=>j.values.filter(b=>b!==null));if(n.length===0||r.length===0)return null;const c=Ye(0,Math.max(0,...r)),l=c[c.length-1]||1,u=t.length===1,p=Math.max(...r),d=Math.min(...r),h=r.reduce((j,b)=>j+b,0),f=o&&u&&d>=0&&h>0?h:null,m=h/r.length,x=Math.abs(m)>=1e3?Math.round(m):Number(m.toPrecision(4)),g=j=>p===d?100:Math.round(32+68*(j-d)/(p-d)),v=j=>j>0&&j<.005?"<1%":`${Math.round(j*100)}%`,w=(j,b)=>i.jsxs("div",{className:"oc-ui-chart-stat",children:[i.jsx("span",{className:"oc-ui-chart-stat-label",children:j}),i.jsxs("span",{className:"oc-ui-chart-stat-val",children:[Ce(s)?s:null,H(b),!Ce(s)&&s?i.jsx("span",{className:"oc-ui-chart-unit",children:ut(s)}):null]})]});return i.jsxs("div",{className:`${a?"":"oc-box "}oc-ui-barchart`,children:[u?i.jsx("div",{className:"oc-ui-chart-summary",children:f!==null?i.jsxs(i.Fragment,{children:[w("Total",f),w("Largest",p)]}):i.jsxs(i.Fragment,{children:[w("Largest",p),w("Average",x)]})}):i.jsx("div",{className:"oc-ui-chart-legend",children:t.map((j,b)=>i.jsxs("span",{className:"oc-ui-legend-item",style:{cursor:"default"},children:[i.jsx("span",{className:"oc-dot",style:{background:F(b)}}),i.jsx("span",{children:j.name})]},b))}),i.jsx("div",{className:"oc-ui-bar-list",children:n.map((j,b)=>{const E=t.map(T=>T.values[b]??null),A=u&&E[0]===p;return i.jsxs("div",{className:"oc-ui-bar-row",children:[i.jsxs("div",{className:"oc-ui-bar-meta",children:[i.jsx("span",{className:`oc-ui-bar-label${A?" is-top":""}`,title:j,children:j}),i.jsxs("span",{className:"oc-ui-bar-vals",children:[E.map((T,S)=>i.jsx("span",{style:u?void 0:{color:F(S)},children:T===null?"–":ce(T,s)},S)),f!==null&&E[0]!==null?i.jsx("span",{className:"oc-ui-bar-share",children:v(E[0]/f)}):null]})]}),E.map((T,S)=>i.jsx("div",{className:"oc-track oc-ui-bar-track",children:T!==null?i.jsx("div",{className:"oc-ui-bar-fill",style:{width:`${f===null?Math.max(0,Math.min(1,T/l))*100:T/f*100}%`,background:u?`color-mix(in srgb, ${F(0)} ${g(T)}%, transparent)`:F(S)}}):null},S))]},b)})})]})}function Ct(e){const n=[];let t=[];return e.forEach((s,o)=>{s===null?(t.length>0&&n.push(t),t=[]):t.push({index:o,point:s})}),t.length>0&&n.push(t),n}function ei({node:e}){const n=lt(e.args[0]),t=Kt(e.args[1]),s=_(e.args[2]),o=k.useContext(Te),[a,r]=k.useState(null),[c,l]=k.useState(null),[u,p]=k.useState(null),d=`oc-area-${k.useId().replace(/[^a-zA-Z0-9_-]/g,"")}`,h=t.flatMap(y=>y.values.slice(0,n.length).filter(N=>N!==null));if(n.length===0||h.length===0)return null;const f=t.length===1,m=f?Ye(Math.min(...h),Math.max(...h)):Ye(Math.min(0,...h),Math.max(0,...h)),x=m[0],g=m[m.length-1]-x||1,v=600,w=140,j=y=>n.length<2?.5:y/(n.length-1),b=y=>1-(y-x)/g,E=(c!==null&&c<t.length?c:null)??(u!==null&&u<t.length?u:null),A=y=>!f&&E!==null&&E!==y,T=f?t[0].values.slice(0,n.length).findIndex(y=>y!==null):-1;let S=null;if(f){const y=t[0].values.slice(0,n.length);for(let N=y.length-1;N>=0;N-=1){const z=y[N];if(z!=null){S={index:N,point:z};break}}}const O=T>=0?t[0].values[T]??0:0,q=S&&T>=0&&O!==0&&S.index!==T?(S.point-O)/Math.abs(O)*100:null,ge=Math.max(1,Math.ceil((n.length-1)/5)),ie=n.map((y,N)=>({label:y,index:N})).filter(({index:y})=>y%ge===0||y===n.length-1),C=a!==null&&a<n.length?a:null,I=C===null?0:j(C),M=y=>{const N=y.currentTarget.getBoundingClientRect();if(N.width<=0||n.length===0)return;const z=Math.min(1,Math.max(0,(y.clientX-N.left)/N.width));r(n.length<2?0:Math.round(z*(n.length-1)))},Y=y=>!f&&y===m[m.length-1]?ce(y,s):H(y);return i.jsxs("div",{className:`${o?"":"oc-box "}oc-ui-linechart`,dir:"ltr",children:[f&&S?i.jsxs("div",{className:"oc-ui-line-headline",children:[i.jsxs("span",{className:"oc-ui-line-latest",children:[Ce(s)?s:null,H(S.point),!Ce(s)&&s?i.jsx("span",{className:"oc-ui-chart-unit",children:ut(s)}):null]}),q!==null?i.jsxs("span",{className:"oc-ui-line-change",children:[q>0?"+":"",H(Math.round(q)),"% since ",n[T]]}):null]}):f?null:i.jsx("div",{className:"oc-ui-chart-legend",children:t.map((y,N)=>i.jsxs("button",{type:"button","aria-pressed":u===N,className:`oc-ui-legend-item${A(N)?" is-dim":""}${E===N?" is-active":""}`,onPointerEnter:()=>l(N),onPointerLeave:()=>l(null),onClick:()=>p(z=>z===N?null:N),children:[i.jsx("span",{className:"oc-dot",style:{background:F(N)}}),i.jsx("span",{children:y.name})]},N))}),i.jsxs("div",{className:"oc-ui-line-grid",children:[i.jsxs("div",{className:"oc-ui-y-axis",children:[m.map(y=>i.jsx("span",{className:"oc-ui-y-tick-sizer","aria-hidden":!0,children:Y(y)},`s-${y}`)),m.map(y=>i.jsx("span",{className:"oc-ui-y-tick",style:{top:`${b(y)*100}%`},children:Y(y)},y))]}),i.jsxs("div",{className:"oc-ui-plot",onPointerMove:M,onPointerDown:M,onPointerLeave:()=>r(null),children:[i.jsxs("svg",{viewBox:`0 0 ${v} ${w}`,className:"oc-ui-plot-svg",preserveAspectRatio:"none","aria-hidden":!0,children:[m.map(y=>i.jsx("line",{x1:0,x2:v,y1:b(y)*w,y2:b(y)*w,stroke:"var(--border-subtle)",strokeWidth:1,strokeOpacity:y===0&&!f?1:.7,vectorEffect:"non-scaling-stroke"},y)),f?i.jsxs(i.Fragment,{children:[i.jsx("defs",{children:i.jsxs("linearGradient",{id:d,x1:"0",x2:"0",y1:"0",y2:"1",children:[i.jsx("stop",{offset:"0%",stopColor:F(0),stopOpacity:.28}),i.jsx("stop",{offset:"100%",stopColor:F(0),stopOpacity:0})]})}),Ct(t[0].values.slice(0,n.length)).map((y,N)=>i.jsx("polygon",{fill:`url(#${d})`,points:[`${j(y[0].index)*v},${w}`,...y.map(({index:z,point:W})=>`${j(z)*v},${b(W)*w}`),`${j(y[y.length-1].index)*v},${w}`].join(" ")},N))]}):null,C!==null?i.jsx("line",{x1:I*v,x2:I*v,y1:0,y2:w,stroke:"var(--text-muted)",strokeWidth:1,strokeOpacity:.65,vectorEffect:"non-scaling-stroke"}):null,t.map((y,N)=>i.jsx("g",{opacity:A(N)?.16:1,onPointerEnter:f?void 0:()=>l(N),onPointerLeave:f?void 0:()=>l(null),children:Ct(y.values.slice(0,n.length)).map((z,W)=>{const _e=z.map(({index:be,point:ft})=>`${j(be)*v},${b(ft)*w}`).join(" ");return i.jsxs(L.Fragment,{children:[f?null:i.jsx("polyline",{fill:"none",stroke:"transparent",strokeWidth:14,vectorEffect:"non-scaling-stroke",points:_e}),i.jsx("polyline",{fill:"none",stroke:F(N),strokeWidth:f?2.5:2,strokeLinejoin:"round",strokeLinecap:"round",vectorEffect:"non-scaling-stroke",points:_e})]},W)})},N))]}),t.map((y,N)=>y.values.slice(0,n.length).map((z,W)=>{if(z===null)return null;const _e=(y.values[W-1]??null)===null&&(y.values[W+1]??null)===null,be=f&&(S==null?void 0:S.index)===W;if(!(n.length<=12)&&!_e&&!be&&C!==W)return null;const mt=C===W||be?9:6;return i.jsx("span",{className:"oc-ui-plot-dot",style:{width:mt,height:mt,opacity:A(N)?.16:1,left:`${j(W)*100}%`,top:`${b(z)*100}%`,background:F(N),boxShadow:C===W||be?"0 0 0 2px var(--bg-surface)":void 0}},`${N}-${W}`)})),f&&S&&C===null?i.jsx("span",{className:"oc-ui-plot-end-label",style:{left:`${j(S.index)*100}%`,top:`${b(S.point)*100}%`,transform:`translate(${j(S.index)>.88?"-100%":"-50%"}, ${b(S.point)<.22?"8px":"calc(-100% - 8px)"})`},children:ce(S.point,s)}):null,C!==null?i.jsxs("div",{className:"oc-ui-tooltip",style:{left:`${I*100}%`,transform:I>.5?"translateX(calc(-100% - 8px))":"translateX(8px)"},children:[i.jsx("strong",{children:n[C]}),t.map((y,N)=>{const z=y.values[C];return i.jsxs("span",{style:{display:"flex",alignItems:"center",gap:6,opacity:A(N)?.4:1},children:[i.jsx("span",{className:"oc-dot",style:{background:F(N)}}),f?null:i.jsx("span",{style:{color:"var(--text-secondary)"},children:y.name}),i.jsx("span",{style:{marginLeft:"auto",fontVariantNumeric:"tabular-nums"},children:z==null?"–":ce(z,s)})]},N)})]}):null]}),i.jsx("span",{}),i.jsx("div",{className:"oc-ui-x-axis",children:ie.map(({label:y,index:N})=>{const z=N===0?"0%":N===n.length-1?"-100%":"-50%";return i.jsx("span",{className:"oc-ui-x-tick",style:{left:`${j(N)*100}%`,transform:`translateX(${z})`},children:y},N)})})]})]})}function ti({node:e}){const n=R(e.args[0]),t=Array.isArray(e.args[1])?e.args[1]:[],s=_(e.args[2]),o=Ee(e.args[3],!1),a=k.useContext(se),r=t.map(p=>{if(typeof p=="string")return{label:p,description:void 0};const d=ct(p);return d&&typeof d.label=="string"?{label:d.label,description:_(d.description)}:null}).filter(p=>p!==null);if(!n||r.length===0)return null;const c=a.values[n],l=Array.isArray(c)?c:c?[c]:[],u=p=>{if(!a.disabled){if(!o){a.setValue(n,p);return}a.setValue(n,l.includes(p)?l.filter(d=>d!==p):[...l,p])}};return i.jsxs("div",{className:"oc-ui-choice",children:[s?i.jsx("span",{className:"oc-ui-field-label",children:s}):null,i.jsx("div",{className:"oc-ui-choice-list",role:o?"group":"radiogroup","aria-label":s||n,children:r.map(p=>{const d=l.includes(p.label);return i.jsxs("label",{className:`oc-ui-choice-opt${a.disabled?" is-disabled":""}`,children:[i.jsxs("span",{className:`oc-ui-choice-row${d?" is-selected":""}`,children:[i.jsx("input",{type:o?"checkbox":"radio",name:o?void 0:`oc-choice-${n}`,checked:d,disabled:a.disabled,onChange:()=>u(p.label)}),i.jsx("span",{children:p.label})]}),p.description?i.jsx("span",{className:"oc-ui-choice-desc",children:p.description}):null]},p.label)})})]})}function ni({node:e}){const n=R(e.args[0]),t=_(e.args[1]),s=_(e.args[2]),o=Ee(e.args[3],!1),a=k.useContext(se);if(!n)return null;const r=a.values[n],c=Array.isArray(r)?r.join(", "):r??"";return i.jsxs("label",{className:"oc-ui-input-wrap",children:[t?i.jsx("span",{className:"oc-ui-field-label",children:t}):null,o?i.jsx("textarea",{className:"field-input",rows:2,value:c,placeholder:s,disabled:a.disabled,onChange:l=>a.setValue(n,l.target.value)}):i.jsx("input",{type:"text",className:"field-input",value:c,placeholder:s,disabled:a.disabled,onChange:l=>a.setValue(n,l.target.value)})]})}function si({node:e}){const n=R(e.args[0]),t=V(e.args[1])??0,s=V(e.args[2])??100,o=_(e.args[3]),a=V(e.args[4])??1,r=V(e.args[5]),c=_(e.args[6]),l=k.useContext(se);if(!n||s<=t)return null;const u=Number(l.values[n]),p=Number.isFinite(u)?u:Yt(t,s,a,r);return i.jsxs("label",{className:"oc-ui-slider",children:[i.jsxs("span",{className:"oc-ui-slider-head",children:[i.jsx("span",{className:"oc-ui-field-label",children:o||n}),i.jsx("span",{className:"oc-ui-slider-val",children:ce(p,c)})]}),i.jsx("input",{type:"range",className:"oc-ui-slider-range",min:t,max:s,step:a>0?a:1,value:p,disabled:l.disabled,onChange:d=>l.setValue(n,d.target.value)}),i.jsxs("span",{className:"oc-ui-slider-bounds",children:[i.jsx("span",{children:ce(t,c)}),i.jsx("span",{children:ce(s,c)})]})]})}function ii({node:e}){const n=R(e.args[0]),t=_(e.args[1]),s=Ee(e.args[2],!1),o=k.useContext(se);if(!n)return null;const a=o.values[n],r=Array.isArray(a)?"":a??"";return i.jsxs("label",{className:"oc-ui-date",children:[t?i.jsx("span",{className:"oc-ui-field-label",children:t}):null,i.jsx("input",{type:s?"datetime-local":"date",className:"field-input",value:r,disabled:o.disabled,onChange:c=>o.setValue(n,c.target.value)})]})}function oi({node:e}){const n=R(e.args[0]),t=_(e.args[1]),s=_(e.args[2]),o=k.useContext(se),a=k.useContext(Jt);if(!n)return null;const r=dt(o.uniqueTitles,a,s),c=o.chosen.get(r)===n,l=t==="primary"&&!o.chosen.has(r);return i.jsxs("button",{type:"button",className:`oc-ui-btn${c?" is-chosen":l?" is-primary":""}`,"aria-pressed":c,disabled:o.disabled,onClick:()=>o.press(n,r),children:[c?i.jsx(Ae,{size:14}):null,i.jsx("span",{children:n})]})}function ue({node:e}){switch(e.typeName){case"Stack":return i.jsx(Ds,{node:e});case"Row":return i.jsx(Us,{node:e});case"Card":return i.jsx(Ws,{node:e});case"Tabs":return i.jsx(Fs,{node:e});case"Details":return i.jsx(Hs,{node:e});case"Text":return i.jsx(Zs,{node:e});case"Badge":return i.jsx(Vs,{node:e});case"Callout":return i.jsx(Gs,{node:e});case"KeyValue":return i.jsx(qs,{node:e});case"Table":return i.jsx(Ys,{node:e});case"Stat":return i.jsx(Xs,{node:e});case"Progress":return i.jsx(Js,{node:e});case"Steps":return i.jsx(Ks,{node:e});case"BarChart":return i.jsx(Qs,{node:e});case"LineChart":return i.jsx(ei,{node:e});case"Choice":return i.jsx(ti,{node:e});case"Input":return i.jsx(ni,{node:e});case"Slider":return i.jsx(si,{node:e});case"DateInput":return i.jsx(ii,{node:e});case"Button":return i.jsx(oi,{node:e});default:return null}}function ai(e,n,t,s,o){var l;const a=["The user answered the UI block in your previous reply:"],r=[],c=[];for(const u of e){const p=n.get(u)??void 0,d=((l=t.get(u))==null?void 0:l.trim())||void 0;if(p||d){r.push({...p?{button:p}:{},...u?{value:u}:{},...d?{note:d}:{}});const h=p??"note only";a.push(u?`- ${u}: ${h}`:`- ${h}`),d&&a.push(`  Their note: ${d}`)}else c.push(u)}for(const u of s){const p=o[u.name],d=Array.isArray(p)?p.join(", "):p==null?void 0:p.trim();d&&a.push(/[?:]$/.test(u.label)?`- ${u.label} ${d}`:`- ${u.label}: ${d}`)}return c.length>0&&a.push(`Skipped: ${c.map(u=>u||"untitled decision").join(", ")}.`),{summary:a.join(`
`),data:{picks:r,values:o,skipped:c}}}const ri=L.memo(function({source:n,interactive:t=!0,streaming:s=!1,onSubmitAnswer:o,onOpenFile:a,persistenceSessionId:r,persistencePrefix:c}){k.useInsertionEffect(qt,[]);const l=k.useMemo(()=>Is(n,{streaming:s}),[n,s]),u=l.kind==="ready"||l.kind==="streaming"?l.root:null,p=k.useMemo(()=>r&&u?{sessionId:r,prefix:c??"ui",detailsPaths:Ps(u)}:null,[r,c,u]),d=k.useMemo(()=>u?Ms(u):[],[u]),h=k.useMemo(()=>u?zs(u):new Set,[u]),f=k.useMemo(()=>u?Bs(u,h):[],[u,h]),[m,x]=k.useState({}),[g,v]=k.useState(()=>new Map),[w,j]=k.useState(()=>new Map),[b,E]=k.useState(!1),A=k.useMemo(()=>{const C={};for(const I of d)I.initial!==void 0&&(C[I.name]=I.initial);return{...C,...m}},[d,m]),S=!(t&&!s&&!!o&&!b),O=k.useCallback((C,I)=>{if(!o||b)return;const{summary:M,data:Y}=ai(f,C,I,d,A);E(!0),o(M,Y)},[o,b,f,d,A]),q=k.useMemo(()=>({values:A,disabled:S,chosen:g,notes:w,uniqueTitles:h,interactive:t,setValue:(C,I)=>x(M=>({...M,[C]:I})),setNote:(C,I)=>j(M=>{const Y=new Map(M);return Y.set(C,I),Y}),answerWithNote:C=>{if(S)return;const I=new Map(g);I.set(C,null),v(I),f.length>0&&f.every(M=>I.has(M))&&O(I,w)},reopen:C=>{S||v(I=>{const M=new Map(I);return M.delete(C),M})},press:(C,I)=>{if(S)return;const M=new Map(g);M.get(I)===C?M.delete(I):M.set(I,C),v(M),f.length>0&&f.every(Y=>M.has(Y))&&O(M,w)}}),[A,S,g,w,h,t,f,O]);if(l.kind==="streaming")return l.root?i.jsxs("div",{className:"oc-ui-block is-streaming","data-oc-ui-block":"",children:[i.jsx(Ke.Provider,{value:p,children:i.jsx(Je.Provider,{value:a,children:i.jsx(se.Provider,{value:q,children:i.jsx(ue,{node:l.root})})})}),i.jsxs("div",{className:"oc-ui-streaming-footer",role:"status","aria-live":"polite",children:[i.jsx(bt,{size:12,className:"spin"}),i.jsx("span",{children:"Rendering visual…"})]})]}):i.jsx("div",{className:"oc-ui-block",children:i.jsxs("div",{className:"oc-ui-streaming",role:"status","aria-live":"polite",children:[i.jsx(bt,{size:14,className:"spin"}),i.jsx("span",{children:"Rendering visual…"})]})});if(l.kind==="invalid")return i.jsx("div",{className:"oc-ui-block",children:i.jsxs("div",{className:"oc-ui-invalid",children:[i.jsx("div",{className:"oc-ui-invalid-title",children:"Could not render UI block"}),i.jsx("ul",{className:"oc-ui-invalid-list",children:l.errors.map((C,I)=>i.jsx("li",{children:C},I))}),i.jsxs("details",{className:"oc-ui-invalid-source",children:[i.jsx("summary",{children:"Source"}),i.jsx("pre",{children:i.jsx("code",{children:n})})]})]})});const ge=f.length===0&&d.length>0,ie=Object.values(A).some(C=>Array.isArray(C)?C.length>0:C.trim()!=="");return i.jsxs("div",{className:"oc-ui-block","data-oc-ui-block":"",children:[i.jsx(Ke.Provider,{value:p,children:i.jsx(Je.Provider,{value:a,children:i.jsx(se.Provider,{value:q,children:i.jsx(ue,{node:l.root})})})}),ge&&!b&&t&&o?i.jsx("div",{children:i.jsx("button",{type:"button",className:"oc-ui-btn is-solid",disabled:!ie,onClick:()=>O(g,w),children:"Send"})}):null,t&&o&&(b||g.size>0)?i.jsx("div",{className:"oc-ui-footer-bar","aria-live":"polite",children:b?i.jsxs("span",{className:"oc-ui-sent-badge",children:[i.jsx(it,{size:14}),i.jsx("span",{children:"Sent"})]}):i.jsxs(i.Fragment,{children:[f.length>1?i.jsxs("span",{children:[g.size," of ",f.length," chosen"]}):null,i.jsx("button",{type:"button",className:"oc-ui-btn-ghost",onClick:()=>O(g,w),children:"Send chosen"})]})}):null,l.dropped.length>0?i.jsxs("div",{className:"oc-ui-invalid",children:[i.jsx("div",{className:"oc-ui-invalid-title",children:"Some parts were omitted"}),i.jsx("ul",{className:"oc-ui-invalid-list",children:l.dropped.map((C,I)=>i.jsx("li",{children:C},I))})]}):null]})});function ye(e){const n=e.trim();if(!/^https?:\/\//i.test(n))return!1;try{const t=new URL(n);return t.protocol==="http:"||t.protocol==="https:"}catch{return!1}}const Qt=new Set(["ts","tsx","mts","cts","js","jsx","mjs","cjs","py","pyi","go","rs","java","kt","swift","rb","php","c","cpp","h","hpp","css","scss","sass","less","html","htm","xml","svg","json","jsonc","yaml","yml","toml","md","mdx","sql","sh","bash","zsh","fish","txt","env","ini","conf","lock","csv","diff","patch","png","jpg","jpeg","webp","gif"]),Oe=new Set(["dockerfile","makefile","readme","license",".env",".gitignore",".npmrc","package.json","tsconfig.json"]);function Fe(e){const n=/^(.*?)#L(\d+)(?:-L?(\d+))?$/i.exec(e);if(n){const s=Number(n[2]),o=n[3]?Number(n[3]):void 0;return{cleanPath:n[1],line:s,lineLabel:o&&o!==s?`L${s}–${o}`:`L${s}`}}const t=/^(.*?):(\d+)(?:-(\d+))?$/.exec(e);if(t){const s=Number(t[2]),o=t[3]?Number(t[3]):void 0;return{cleanPath:t[1],line:s,lineLabel:o&&o!==s?`L${s}–${o}`:`:${s}`}}return{cleanPath:e}}function ke(e){var p;const n=e.trim();if(!n)return null;if(/^file:\/\//i.test(n))try{const d=new URL(n);let h=decodeURIComponent(d.pathname);/^\/[A-Za-z]:\//.test(h)&&(h=h.slice(1));const f=h+(d.hash||""),{cleanPath:m,line:x,lineLabel:g}=Fe(f);if(!m)return null;const v=m.replace(/\/+$/,"").split("/").pop()??"",w=v.includes(".")&&!v.startsWith("."),j=m.endsWith("/")||!w&&!Oe.has(v.toLowerCase());return{path:m,line:x,lineLabel:g,isDirectory:j}}catch{const d=n.replace(/^file:\/\//i,""),{cleanPath:h,line:f,lineLabel:m}=Fe(d);return h?{path:h,line:f,lineLabel:m}:null}if(/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(n)||n.startsWith("#"))return null;const{cleanPath:t,line:s,lineLabel:o}=Fe(n);if(!t||/\s/.test(t))return null;const a=((p=t.replace(/\/+$/,"").split("/").pop())==null?void 0:p.toLowerCase())??"",r=a.lastIndexOf("."),c=r>0?a.slice(r+1):"";if(!(t.includes("/")||s!==void 0||Oe.has(a)||c.length>0&&Qt.has(c)))return null;const u=t.endsWith("/")||!c&&!Oe.has(a);return{path:t,line:s,lineLabel:o,isDirectory:u}}const li=/^(?:\.{0,2}\/|~\/)?(?:[A-Za-z0-9_@.-]+\/)*[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,10}(?::(\d+)(?:-(\d+))?)?$/;function ci(e){var d,h;const n=e.trim();if(!n||/^https?:\/\//i.test(n)||/\s/.test(n)||n.startsWith("--")||n.startsWith("/api/"))return null;const t=((d=n.split("/").pop())==null?void 0:d.toLowerCase())??"";if(Oe.has(t))return{path:n};const s=li.exec(n);if(!s)return null;const o=n.includes("/"),a=!!s[1],r=a?n.slice(0,n.lastIndexOf(":")):n,c=((h=r.split(".").pop())==null?void 0:h.toLowerCase())??"";if(!o&&!a&&!Qt.has(c)||!o&&!a&&["com","org","net","io","dev","ai","app","co"].includes(c))return null;const l=s[1]?Number(s[1]):void 0,u=s[2]?Number(s[2]):void 0,p=l?u&&u!==l?`L${l}–${u}`:`:${l}`:void 0;return{path:r,line:l,lineLabel:p}}function $t(e,n){let t=e.trim();if(t.startsWith("`")&&t.endsWith("`")&&t.length>2&&(t=t.slice(1,-1).trim()),t.startsWith("/")&&t.length>36){const o=t.replace(/\/+$/,"").split("/").pop();if(o)return o}return t||n.path.split("/").pop()||n.path}function ui(e,n){return n?new RegExp(`(?::|#L|\\bL)${n}\\b`,"i").test(e):!0}function pt(e){const n={},t=/([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;let s;for(;(s=t.exec(e))!==null;)n[s[1].toLowerCase()]=s[2]??s[3]??s[4]??"";return n}function At(e){if(!e)return;const n=e.trim();if(/^\d+(?:\.\d+)?$/.test(n))return`${n}px`;if(/^\d+(?:\.\d+)?(?:px|%|rem|em)$/.test(n))return n}function et(e,n){const t=e.trim();if(!t)return null;if(ye(t))return t;if(n){const s=n(t);if(s)return s}return null}function di(e){return e.toLowerCase().replace(/<[^>]+>/g,"").replace(/[`*_~[\]()]/g,"").replace(/[^\w -]/g,"").trim().replace(/ /g,"-")}function He(e,n){const t=decodeURIComponent(n.slice(1)).toLowerCase();if(!t)return;const s=e.currentTarget.closest(".md-root"),o=typeof CSS<"u"&&typeof CSS.escape=="function"?CSS.escape(t):t.replace(/["\\]/g,"\\$&"),a=(s==null?void 0:s.querySelector(`#${o}`))??document.getElementById(t);a&&(e.preventDefault(),a.scrollIntoView({behavior:"smooth",block:"start"}))}function en(e,n,t,s,o=!1){const a=pt(n),r=a.src??"",c=a.alt??"",l=At(a.width),u=At(a.height),p=et(r,t);if(p){const h={};return l&&(h.width=l),u&&(h.height=u),i.jsx("img",{src:p,alt:c||"Image",className:o?"md-html-img md-html-img-block":"md-html-img",style:Object.keys(h).length?h:void 0,loading:"lazy"},e)}const d=ke(r);return d?je(e,c||d.path.split("/").pop()||"Image",d,s):c?i.jsx("span",{children:c},e):null}const It=new RegExp("\\\\(?<esc>[\\\\`*_{}[\\]()#+\\-.!~|])|``(?<code2>[^`\\n]+(?:`[^`\\n]+)*)``|`(?<code1>[^`\\n]+)`|\\[!\\[(?<limgAlt>[^\\]\\n]*)\\]\\((?<limgSrc>(?:[^)\\s]|\\([^)\\s]*\\))+)\\)\\]\\((?<limgHref>(?:[^)\\s]|\\([^)\\s]*\\))+)\\)|!\\[(?<imgAlt>[^\\]\\n]*)\\]\\((?<imgSrc>(?:[^)\\s]|\\([^)\\s]*\\))+)\\)|\\[(?<linkLabel>(?:[^\\]\\n\\\\]|\\\\.)+)\\]\\((?<linkUrl>(?:[^)\\s]|\\([^)\\s]*\\))+)\\)|(?<htmlBr><br\\s*\\/?>)|<img\\s+(?<htmlImg>[^>\\n]*?)\\/?>|<a\\s+(?<htmlAAttrs>[^>\\n]*?)>(?<htmlABody>.*?)<\\/a>|<(?<htmlTag>strong|b|em|i|code|del|s|kbd|sup|sub)>(?<htmlBody>.*?)<\\/\\k<htmlTag>>|(?<bareUrl>https?:\\/\\/[^\\s<>()]+(?:\\([^\\s<>()]*\\)[^\\s<>()]*)*)|\\*\\*\\*(?<bi>[^*\\n]+)\\*\\*\\*|\\*\\*(?<b1>[^*\\n]+)\\*\\*|(?<![A-Za-z0-9_])__(?<b2>[^_\\n]+)__(?![A-Za-z0-9_])|~~(?<del>[^~\\n]+)~~|\\*(?<em1>[^*\\n]+)\\*|(?<![A-Za-z0-9_])_(?<em2>[^_\\n]+)_(?![A-Za-z0-9_])","gi");function je(e,n,t,s){const o=t.lineLabel&&!ui(n,t.line),a=`${t.path}${t.line?`:${t.line}`:""}`;return s?i.jsxs("button",{type:"button",className:"md-file-chip",title:`Open ${a}`,onClick:()=>s(t.path,t.line),children:[i.jsx(jt,{path:t.path,isDirectory:t.isDirectory,size:13,className:"md-file-chip-ico"}),i.jsx("span",{className:"md-file-chip-name",children:n}),o&&i.jsx("span",{className:"md-file-chip-line",children:t.lineLabel})]},e):i.jsxs("span",{className:"md-file-chip is-static",title:a,children:[i.jsx(jt,{path:t.path,isDirectory:t.isDirectory,size:13,className:"md-file-chip-ico"}),i.jsx("span",{className:"md-file-chip-name",children:n}),o&&i.jsx("span",{className:"md-file-chip-line",children:t.lineLabel})]},e)}function B(e,n,t,s){if(!e)return[];const o=[];let a=0,r=0;for(;a<e.length;){It.lastIndex=a;const c=It.exec(e);if(!c){o.push(a===0?e:e.slice(a));break}c.index>a&&o.push(e.slice(a,c.index)),a=c.index+c[0].length;const l=`${n}-i-${r++}`,u=c.groups??{};if(u.esc!==void 0)o.push(u.esc);else if(u.code2!==void 0||u.code1!==void 0){const p=u.code2??u.code1??"",d=p.trim(),h=ci(d);if(h&&t){const f=h.line?d.slice(0,d.lastIndexOf(":")):d;o.push(je(l,f,h,t))}else o.push(i.jsx("code",{className:"md-inline-code",children:p},l))}else if(u.limgSrc!==void 0&&u.limgHref!==void 0){const p=u.limgAlt??"",d=et(u.limgSrc,s),h=u.limgHref.trim(),f=d?i.jsx("img",{src:d,alt:p||"Image",className:"md-badge-img",loading:"lazy"}):i.jsx("span",{children:p||u.limgSrc});if(ye(h))o.push(i.jsx("a",{href:h,target:"_blank",rel:"noopener noreferrer",className:"md-img-link",title:p||h,children:f},l));else if(h.startsWith("#"))o.push(i.jsx("a",{href:h,className:"md-img-link",onClick:m=>He(m,h),children:f},l));else{const m=ke(h);m&&t?o.push(i.jsx("button",{type:"button",className:"md-img-link-btn",title:`Open ${m.path}`,onClick:()=>t(m.path,m.line),children:f},l)):o.push(i.jsx(L.Fragment,{children:f},l))}}else if(u.imgSrc!==void 0){const p=u.imgAlt??"",d=u.imgSrc.trim(),h=et(d,s);if(h)o.push(i.jsx("img",{src:h,alt:p||"Image",className:"md-inline-img",loading:"lazy"},l));else{const f=ke(d);f?o.push(je(l,p||f.path.split("/").pop()||"Image",f,t)):o.push(i.jsx("span",{children:p||c[0]},l))}}else if(u.linkLabel!==void 0&&u.linkUrl!==void 0){const p=u.linkLabel.replace(/\\([\\`*_{}[\]()#+\-.!~|])/g,"$1"),d=u.linkUrl.trim();if(ye(d))o.push(i.jsxs("a",{href:d,target:"_blank",rel:"noopener noreferrer",className:"md-link",children:[i.jsx("span",{children:B(p,`${l}-l`,t,s)}),i.jsx(Pe,{size:11,strokeWidth:2,className:"md-link-ext","aria-hidden":"true"})]},l));else if(/^conversation:\/\//i.test(d))o.push(i.jsxs("span",{className:"md-conv-chip",title:d,children:[i.jsx(pn,{size:12,strokeWidth:1.9,"aria-hidden":"true"}),i.jsx("span",{children:p})]},l));else{const h=ke(d);if(h){const f=$t(p,h);o.push(je(l,f,h,t))}else d.startsWith("#")?o.push(i.jsx("a",{href:d,className:"md-link",onClick:f=>He(f,d),children:B(p,`${l}-a`,t,s)},l)):o.push(i.jsx("span",{children:B(p,`${l}-t`,t,s)},l))}}else if(u.htmlBr!==void 0)o.push(i.jsx("br",{},l));else if(u.htmlImg!==void 0){const p=en(l,u.htmlImg,s,t,!1);p&&o.push(p)}else if(u.htmlAAttrs!==void 0&&u.htmlABody!==void 0){const d=(pt(u.htmlAAttrs).href??"").trim(),h=B(u.htmlABody,`${l}-ha`,t,s);if(ye(d))o.push(i.jsxs("a",{href:d,target:"_blank",rel:"noopener noreferrer",className:"md-link",children:[i.jsx("span",{children:h}),i.jsx(Pe,{size:11,strokeWidth:2,className:"md-link-ext","aria-hidden":"true"})]},l));else if(d.startsWith("#"))o.push(i.jsx("a",{href:d,className:"md-link",onClick:f=>He(f,d),children:h},l));else{const f=ke(d);f?o.push(je(l,$t(u.htmlABody.replace(/<[^>]+>/g,""),f),f,t)):o.push(i.jsx("span",{children:h},l))}}else if(u.htmlTag!==void 0&&u.htmlBody!==void 0){const p=u.htmlTag.toLowerCase();if(p==="code")o.push(i.jsx("code",{className:"md-inline-code",children:u.htmlBody},l));else if(p==="kbd")o.push(i.jsx("kbd",{className:"md-kbd",children:u.htmlBody},l));else{const d=B(u.htmlBody,`${l}-ht`,t,s);p==="strong"||p==="b"?o.push(i.jsx("strong",{children:d},l)):p==="em"||p==="i"?o.push(i.jsx("em",{children:d},l)):p==="del"||p==="s"?o.push(i.jsx("del",{children:d},l)):p==="sup"?o.push(i.jsx("sup",{children:d},l)):p==="sub"?o.push(i.jsx("sub",{children:d},l)):o.push(i.jsx("span",{children:d},l))}}else if(u.bareUrl!==void 0){let p=u.bareUrl,d="";for(;/[.,;:!?]$/.test(p);)d=p[p.length-1]+d,p=p.slice(0,-1);ye(p)?o.push(i.jsxs(L.Fragment,{children:[i.jsxs("a",{href:p,target:"_blank",rel:"noopener noreferrer",className:"md-link",children:[i.jsx("span",{children:p}),i.jsx(Pe,{size:11,strokeWidth:2,className:"md-link-ext","aria-hidden":"true"})]}),d]},l)):o.push(u.bareUrl)}else if(u.bi!==void 0)o.push(i.jsx("strong",{children:i.jsx("em",{children:B(u.bi,`${l}-bi`,t,s)})},l));else if(u.b1!==void 0||u.b2!==void 0){const p=u.b1??u.b2??"";o.push(i.jsx("strong",{children:B(p,`${l}-b`,t,s)},l))}else if(u.del!==void 0)o.push(i.jsx("del",{children:B(u.del,`${l}-s`,t,s)},l));else if(u.em1!==void 0||u.em2!==void 0){const p=u.em1??u.em2??"";o.push(i.jsx("em",{children:B(p,`${l}-em`,t,s)},l))}}return o}const me=L.memo(function({text:n,label:t="Copy"}){const[s,o]=k.useState(!1),a=k.useRef(null);k.useEffect(()=>()=>{a.current!==null&&window.clearTimeout(a.current)},[]);const r=async()=>{try{const c=typeof n=="function"?n():n;await Sn(c),o(!0),a.current!==null&&window.clearTimeout(a.current),a.current=window.setTimeout(()=>{a.current=null,o(!1)},1800)}catch{o(!1)}};return i.jsxs("button",{type:"button",className:`btn btn-ghost md-copy-btn${s?" is-copied":""}`,onClick:r,"aria-label":t,children:[s?i.jsx(Ae,{size:12.5}):i.jsx(bn,{size:12.5}),i.jsx("span",{children:s?"Copied":t})]})}),pi=new Set(["bash","sh","shell","zsh","fish"]),tn=L.memo(function({language:n,code:t,streaming:s=!1,onRunCommand:o}){const[a,r]=k.useState(!1),c=n.trim().toLowerCase(),l=pi.has(c),u=Zt(n),p=k.useMemo(()=>Ht(t,n,{cache:!s}),[t,n,s]);return i.jsxs("div",{className:"md-code-block",children:[i.jsxs("div",{className:"md-code-header",children:[i.jsxs("span",{className:"md-code-lang",children:[i.jsx(at,{language:n,size:13}),i.jsx("span",{children:u.label})]}),i.jsxs("div",{className:"md-code-actions",children:[l&&o?i.jsxs("button",{type:"button",className:"btn btn-ghost md-copy-btn md-run-btn",onClick:()=>o(t),"aria-label":"Run command",children:[i.jsx(gn,{size:12}),i.jsx("span",{children:"Run"})]}):null,i.jsxs("button",{type:"button",className:`btn btn-ghost md-copy-btn${a?" is-active":""}`,onClick:()=>r(d=>!d),"aria-pressed":a,"aria-label":"Toggle line wrapping",children:[i.jsx(Bt,{size:12}),i.jsx("span",{children:a?"Unwrap":"Wrap"})]}),i.jsx(me,{text:t})]})]}),i.jsx("pre",{className:`md-code-pre${a?" is-wrapped":""}`,children:i.jsx("code",{className:"md-code-lines",children:p.map((d,h)=>i.jsxs("span",{className:"md-code-line",children:[i.jsx("span",{className:"md-code-ln","aria-hidden":"true",children:h+1}),i.jsx("span",{className:"md-code-text",children:d===""?" ":d})]},h))})})]})}),hi=L.memo(function({code:n}){const{lines:t,additions:s,deletions:o}=k.useMemo(()=>{const a=n.replace(/\r\n/g,`
`).split(`
`);let r=0,c=0;for(const l of a)l.startsWith("+")&&!l.startsWith("+++")?r+=1:l.startsWith("-")&&!l.startsWith("---")&&(c+=1);return{lines:a,additions:r,deletions:c}},[n]);return i.jsxs("div",{className:"md-diff-block",children:[i.jsxs("div",{className:"md-code-header",children:[i.jsxs("span",{className:"md-code-lang",children:[i.jsx(Se,{size:13,strokeWidth:1.85,className:"ft-ico ft-diff","aria-hidden":"true"}),i.jsx("span",{children:"Diff"}),(s>0||o>0)&&i.jsxs("span",{className:"md-diff-stats",children:[s>0&&i.jsxs("span",{className:"stat-add",children:["+",s]}),o>0&&i.jsxs("span",{className:"stat-del",children:["−",o]})]})]}),i.jsx("div",{className:"md-code-actions",children:i.jsx(me,{text:n})})]}),i.jsx("div",{className:"md-diff-body",children:t.map((a,r)=>{const c=a.startsWith("+")&&!a.startsWith("+++"),l=a.startsWith("-")&&!a.startsWith("---"),u=a.startsWith("@@"),p=a.startsWith("+++")||a.startsWith("---")||a.startsWith("diff "),d=c?" diff-line-add":l?" diff-line-del":u?" diff-line-hunk":p?" diff-line-meta":"";return i.jsxs("div",{className:`md-diff-line${d}`,children:[i.jsx("span",{className:"md-diff-ln","aria-hidden":"true",children:r+1}),i.jsx("span",{className:"md-diff-text",children:a||" "})]},r)})})]})});function fi(e){const n=e.trim();return!(!/^<svg[\s>]/i.test(n)||/<script[\s>]/i.test(n)||/\son[a-z]+\s*=/i.test(n)||/javascript:/i.test(n))}const mi=L.memo(function({code:n}){const[t,s]=k.useState(!1),o=k.useMemo(()=>fi(n),[n]);if(!o||t)return i.jsxs("div",{children:[o?i.jsx("div",{style:{display:"flex",justifyContent:"flex-end",marginBottom:4},children:i.jsxs("button",{type:"button",className:"btn btn-ghost md-copy-btn",onClick:()=>s(!1),children:[i.jsx(Pt,{size:12}),i.jsx("span",{children:"Preview SVG"})]})}):null,i.jsx(tn,{language:"svg",code:n})]});const a=`data:image/svg+xml;utf8,${encodeURIComponent(n)}`;return i.jsxs("div",{className:"md-code-block",children:[i.jsxs("div",{className:"md-code-header",children:[i.jsxs("span",{className:"md-code-lang",children:[i.jsx(at,{language:"svg",size:13}),i.jsx("span",{children:"SVG"})]}),i.jsxs("div",{className:"md-code-actions",children:[i.jsxs("button",{type:"button",className:"btn btn-ghost md-copy-btn",onClick:()=>s(!0),children:[i.jsx(Dt,{size:12}),i.jsx("span",{children:"Source"})]}),i.jsx(me,{text:n})]})]}),i.jsx("div",{className:"md-svg-preview",children:i.jsx("img",{src:a,alt:"SVG diagram preview"})})]})});function xi(e){var a;const n=e.replace(/\r\n/g,`
`).split(`
`).map(r=>r.trim()).filter(r=>r.length>0&&!r.startsWith("%%")),t=n[0]??"mermaid",s=[],o=/^([A-Za-z0-9_.-]+(?:\[[^\]]*\]|\([^)]*\)|\{[^}]*\})?)\s*(-->|---|-.->|==>|->|->>|-->>)\s*(?:\|([^|]+)\|\s*)?([A-Za-z0-9_.-]+(?:\[[^\]]*\]|\([^)]*\)|\{[^}]*\})?)/;for(const r of n.slice(1)){const c=o.exec(r);c&&s.push({from:c[1],op:c[2],label:(a=c[3])==null?void 0:a.trim(),to:c[4]})}return{kind:t,edges:s,lines:n}}const gi=L.memo(function({code:n}){const[t,s]=k.useState("preview"),o=k.useMemo(()=>xi(n),[n]),a=k.useMemo(()=>t==="source"?Ht(n,"plain",{cache:!1}):[],[n,t]);return i.jsxs("div",{className:"md-code-block",children:[i.jsxs("div",{className:"md-code-header",children:[i.jsxs("span",{className:"md-code-lang",children:[i.jsx(at,{language:"mermaid",size:13}),i.jsxs("span",{children:["Mermaid · ",o.kind]})]}),i.jsxs("div",{className:"md-code-actions",children:[i.jsxs("button",{type:"button",className:"btn btn-ghost md-copy-btn",onClick:()=>s(r=>r==="preview"?"source":"preview"),children:[t==="preview"?i.jsx(Dt,{size:12}):i.jsx(Pt,{size:12}),i.jsx("span",{children:t==="preview"?"Source":"Preview"})]}),i.jsx(me,{text:n})]})]}),t==="preview"?i.jsx("div",{className:"md-mermaid-preview",children:o.edges.length>0?i.jsx("div",{className:"md-mermaid-nodes",children:o.edges.map((r,c)=>i.jsxs("div",{className:"md-mermaid-edge",children:[i.jsx("span",{className:"md-mermaid-node",children:r.from}),i.jsx("span",{className:"md-mermaid-arrow",children:r.label?`${r.op} ${r.label} ${r.op}`:r.op}),i.jsx("span",{className:"md-mermaid-node",children:r.to})]},c))}):i.jsx("pre",{className:"md-code-pre",children:i.jsx("code",{children:o.lines.join(`
`)})})}):i.jsx("pre",{className:"md-code-pre",children:i.jsx("code",{className:"md-code-lines",children:a.map((r,c)=>i.jsxs("span",{className:"md-code-line",children:[i.jsx("span",{className:"md-code-ln","aria-hidden":"true",children:c+1}),i.jsx("span",{className:"md-code-text",children:r===""?" ":r})]},c))})})]})});function tt(e){let n=e.trim();n.startsWith("|")&&(n=n.slice(1)),n.endsWith("|")&&(n=n.slice(0,-1));const t=[];let s="";for(let o=0;o<n.length;o+=1){if(n[o]==="\\"&&n[o+1]==="|"){s+="|",o+=1;continue}if(n[o]==="|"){t.push(s.trim()),s="";continue}s+=n[o]}return t.push(s.trim()),t}function nt(e){if(!e.includes("|")&&!e.includes("-"))return null;const n=tt(e);if(n.length===0)return null;const t=[];for(const s of n){if(!/^:?-{2,}:?$/.test(s))return null;s.startsWith(":")&&s.endsWith(":")?t.push("center"):s.endsWith(":")?t.push("right"):t.push("left")}return t}function Et(e){return/[",\n]/.test(e)?`"${e.replace(/"/g,'""')}"`:e}const bi=L.memo(function({headers:n,alignments:t,rows:s,onOpenFile:o,resolveImageSrc:a}){const[r,c]=k.useState(!1),l=()=>{const d=t.map(h=>h==="center"?":---:":h==="right"?"---:":"---");return[`| ${n.join(" | ")} |`,`| ${d.join(" | ")} |`,...s.map(h=>`| ${n.map((f,m)=>h[m]??"").join(" | ")} |`)].join(`
`)},u=()=>[n.map(Et).join(","),...s.map(d=>n.map((h,f)=>Et(d[f]??"")).join(","))].join(`
`),p=()=>{const d=new Blob([u()],{type:"text/csv;charset=utf-8"}),h=URL.createObjectURL(d),f=document.createElement("a");f.href=h,f.download="table.csv",f.click(),URL.revokeObjectURL(h)};return i.jsxs("div",{className:"md-table-container",children:[i.jsxs("div",{className:"md-table-toolbar",children:[i.jsx(me,{text:l,label:"MD"}),i.jsx(me,{text:u,label:"CSV"}),i.jsxs("button",{type:"button",className:"btn btn-ghost md-copy-btn",onClick:p,"aria-label":"Download CSV",children:[i.jsx(hn,{size:12}),i.jsx("span",{children:"Export"})]}),i.jsxs("button",{type:"button",className:`btn btn-ghost md-copy-btn${r?" is-active":""}`,onClick:()=>c(d=>!d),"aria-pressed":!r,children:[i.jsx(Bt,{size:12}),i.jsx("span",{children:r?"Wrap":"No wrap"})]})]}),i.jsx("div",{className:"md-table-scroll",children:i.jsxs("table",{className:`md-table${r?" is-nowrap":""}`,children:[i.jsx("thead",{children:i.jsx("tr",{children:n.map((d,h)=>i.jsx("th",{style:{textAlign:t[h]??"left"},children:B(d,`th-${h}`,o,a)},h))})}),i.jsx("tbody",{children:s.map((d,h)=>i.jsx("tr",{children:n.map((f,m)=>i.jsx("td",{style:{textAlign:t[m]??"left"},children:B(d[m]??"",`td-${h}-${m}`,o,a)},m))},h))})]})})]})}),Lt=/^\s*<(div|p)(?:\s+([^>]*))?>\s*$/i,Tt=/^\s*<img\s+([^>]*?)\/?>\s*$/i,_t=/^\s*<br\s*\/?>\s*$/i,Rt=/^\s*<hr\s*\/?>\s*$/i,vi=/^(?:\s*(?:!\[[^\]\n]*\]\((?:[^)\s]|\([^)\s]*\))+\)|\[!\[[^\]\n]*\]\((?:[^)\s]|\([^)\s]*\))+\)\]\((?:[^)\s]|\([^)\s]*\))+\)|<img\s+[^>\n]*\/?>|<a\s+[^>\n]*><img\s+[^>\n]*\/?><\/a>)\s*)+$/i,yi=/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i,ki=/^(\s*)([-*+])\s+(.*)$/,ji=/^(\s*)(\d+)\.\s+(.*)$/,wi=/^\[([ xX])\]\s+(.*)$/;function Ne(e){let n=0;for(let t=0;t<e.length;t+=1)n+=e[t]==="	"?2:1;return n}function Mt(e,n){let t=0,s=0;for(;s<e.length&&t<n;)if(e[s]==="	")t+=2,s+=1;else if(e[s]===" ")t+=1,s+=1;else break;return e.slice(s)}function he(e){const n=ki.exec(e);if(n)return{indent:Ne(n[1]),ordered:!1,num:0,rest:n[3]};const t=ji.exec(e);return t?{indent:Ne(t[1]),ordered:!0,num:Number(t[2]),rest:t[3]}:null}function Ni(e,n){var l,u,p;const t=he(e[n]),s=t.indent,o=t.ordered,a=o?t.num:1,r=[];let c=n;for(;c<e.length;){const d=he(e[c]);if(!d||d.ordered!==o||d.indent!==s)break;let h=d.rest,f;if(!o){const b=wi.exec(h);b&&(f=b[1].toLowerCase()==="x",h=b[2])}const m=[h],x=[];c+=1;let g=!1,v="",w=0;for(;c<e.length;){const b=e[c];if(g){x.push(b);const O=b.trim();O.startsWith(v.repeat(w))&&/^[`~]+$/.test(O)&&(g=!1),c+=1;continue}if(b.trim()===""){let O=c+1;for(;O<e.length&&e[O].trim()==="";)O+=1;if(O>=e.length)break;const q=e[O],ge=Ne(((l=/^(\s*)/.exec(q))==null?void 0:l[1])??""),ie=he(q);if(ge>=s+2){x.push(""),c+=1;continue}if(ie&&ie.ordered===o&&ie.indent===s){c=O;break}break}const E=Ne(((u=/^(\s*)/.exec(b))==null?void 0:u[1])??""),A=he(b);if(A&&A.ordered===o&&A.indent===s||E<s)break;if(E<=s+1){if(x.length===0&&!A&&!/^(`{3,}|~{3,})/.test(b.trimStart())&&!/^#{1,6}\s+/.test(b)&&!/^\s*>\s?/.test(b)&&!/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(b)&&!(b.includes("|")&&c+1<e.length&&nt(e[c+1])!==null)){m.push(b.trim()),c+=1;continue}break}const T=Mt(b,s+2),S=/^(`{3,}|~{3,})([^\n]*)$/.exec(T.trimStart());S&&(g=!0,v=S[1][0],w=S[1].length),x.push(b),c+=1}let j=[];if(x.length>0){let b=1/0;for(const T of x){if(T.trim()==="")continue;const S=Ne(((p=/^(\s*)/.exec(T))==null?void 0:p[1])??"");S<b&&(b=S)}const E=Number.isFinite(b)?b:s+2,A=x.map(T=>T.trim()===""?"":Mt(T,E)).join(`
`);j=ht(A)}r.push({lines:m,checked:f,children:j})}return{block:{type:"list",ordered:o,start:a,items:r},nextIndex:c}}const Si=100,Ci=4e5,$i=32e3,J=new Map;let Ze=0;function ht(e){var o,a;const n=e.replace(/\r\n/g,`
`).split(`
`),t=[];let s=0;for(;s<n.length;){const r=n[s];if(r.trim()===""){s+=1;continue}const c=/^(`{3,}|~{3,})([^\n]*)$/.exec(r.trimStart());if(c){const f=c[1],m=f[0],x=f.length,g=c[2].trim()||"text",v=[];let w=!1;for(s+=1;s<n.length;){const j=n[s].trim();if(j.startsWith(m.repeat(x))&&/^[`~]+$/.test(j)){w=!0,s+=1;break}v.push(n[s]),s+=1}t.push({type:"code",language:g,code:v.join(`
`),closed:w});continue}if(/^\s*<!--/.test(r)){let f=s;for(;f<n.length&&!n[f].includes("-->");)f+=1;s=Math.min(n.length,f+1);continue}if(_t.test(r)){t.push({type:"spacer"}),s+=1;continue}if(Rt.test(r)){t.push({type:"hr"}),s+=1;continue}const l=Tt.exec(r);if(l){t.push({type:"htmlImage",attrs:l[1]}),s+=1;continue}const u=Lt.exec(r);if(u){const f=u[1].toLowerCase(),x=(o=pt(u[2]??"").align)==null?void 0:o.toLowerCase(),g=x==="center"||x==="left"||x==="right"?x:void 0,v=new RegExp(`^\\s*<${f}(?:\\s+[^>]*)?>\\s*$`,"i"),w=new RegExp(`^\\s*<\\/${f}>\\s*$`,"i");let j=1,b=s+1;const E=[];let A=!1;for(;b<n.length;){if(v.test(n[b]))j+=1,E.push(n[b]);else if(w.test(n[b])){if(j-=1,j===0){A=!0,b+=1;break}E.push(n[b])}else E.push(n[b]);b+=1}if(A){t.push({type:"container",align:g,children:ht(E.join(`
`))}),s=b;continue}}if(/^\s*<\/(?:div|p)>\s*$/i.test(r)){s+=1;continue}if(/^\s*<details(?:\s+open)?>\s*$/i.exec(r)){let f="Details";const m=[];let x=s+1,g=!1;for(;x<n.length;){const v=n[x];if(/^\s*<\/details>\s*$/i.test(v)){g=!0,x+=1;break}const w=/^\s*<summary>(.*?)<\/summary>\s*$/i.exec(v);w?f=w[1].trim()||"Details":m.push(v),x+=1}if(g){t.push({type:"details",summary:f,body:m.join(`
`).trim()}),s=x;continue}}if(r.includes("|")&&s+1<n.length){const f=nt(n[s+1]);if(f){const m=tt(r);if(m.length===f.length){const x=[];let g=s+2;for(;g<n.length&&n[g].trim()!==""&&n[g].includes("|");)x.push(tt(n[g])),g+=1;t.push({type:"table",headers:m,alignments:f,rows:x}),s=g;continue}}}if(/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(r)){t.push({type:"hr"}),s+=1;continue}const d=/^(#{1,6})\s+(.+?)\s*#*$/.exec(r);if(d){const f=d[1].length;t.push({type:"heading",level:f,text:d[2]}),s+=1;continue}if(/^\s*>\s?/.test(r)){const f=[];for(;s<n.length&&/^\s*>\s?/.test(n[s]);)f.push(n[s].replace(/^\s*>\s?/,"")),s+=1;const m=f.length>0?yi.exec(f[0].trim()):null;if(m){const x=m[1].toLowerCase(),g=(a=m[2])==null?void 0:a.trim(),v=g?[g,...f.slice(1)]:f.slice(1);t.push({type:"alert",kind:x,lines:v})}else t.push({type:"blockquote",lines:f});continue}if(he(r)){const{block:f,nextIndex:m}=Ni(n,s);t.push(f),s=m;continue}const h=[];for(;s<n.length&&n[s].trim()!==""&&!/^(`{3,}|~{3,})/.test(n[s].trimStart())&&!/^\s*<!--/.test(n[s])&&!_t.test(n[s])&&!Rt.test(n[s])&&!Tt.test(n[s])&&!Lt.test(n[s])&&!/^\s*<\/(?:div|p)>\s*$/i.test(n[s])&&!/^\s*<details(?:\s+open)?>\s*$/i.test(n[s])&&!(n[s].includes("|")&&s+1<n.length&&nt(n[s+1])!==null)&&!/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(n[s])&&!/^#{1,6}\s+/.test(n[s])&&!/^\s*>\s?/.test(n[s])&&!he(n[s]);)h.push(n[s]),s+=1;h.length===0&&(h.push(r),s+=1),t.push({type:"paragraph",lines:h})}return t}function Ai(e,n=!0){const t=n&&e.length<=$i;if(t){const o=J.get(e);if(o!==void 0)return J.delete(e),J.set(e,o),o.blocks}const s=ht(e);if(t){const o=e.length;for(;J.size>=Si||J.size>0&&Ze+o>Ci;){const a=J.keys().next().value;if(a===void 0)break;const r=J.get(a);J.delete(a),r&&(Ze-=r.chars)}J.set(e,{blocks:s,chars:o}),Ze+=o}return s}const Ii={note:{label:"Note",Icon:Ot},tip:{label:"Tip",Icon:xn},important:{label:"Important",Icon:mn},warning:{label:"Warning",Icon:zt},caution:{label:"Caution",Icon:fn}},Ei=L.memo(function({kind:n,lines:t,onOpenFile:s,resolveImageSrc:o}){const{label:a,Icon:r}=Ii[n];return i.jsxs("div",{className:`md-alert md-alert-${n}`,children:[i.jsxs("div",{className:"md-alert-head",children:[i.jsx(r,{size:15}),i.jsx("span",{children:a})]}),t.map((c,l)=>c.trim()===""?null:i.jsx("p",{className:"md-p",children:B(c,`al-${l}`,s,o)},l))]})}),Li=L.memo(function({blockKey:n,summary:t,body:s,interactive:o,onSubmitUiAnswer:a,onRunCommand:r,onOpenFile:c,resolveImageSrc:l,persistenceSessionId:u,persistencePrefix:p}){const d=p?`${p}:md-details:${n}`:`md-details:${n}`,[h,f]=Ft(u,d),m=p?`${p}:${n}`:n,x=i.jsxs(i.Fragment,{children:[i.jsxs("summary",{children:[i.jsx(Ge,{size:14,className:"md-details-chev","aria-hidden":"true"}),i.jsx("span",{children:B(t,`${n}-sum`,c,l)})]}),i.jsx("div",{className:"md-details-body",children:i.jsx(nn,{content:s,compact:!0,interactive:o,onSubmitUiAnswer:a,onRunCommand:r,onOpenFile:c,resolveImageSrc:l,persistenceSessionId:u,persistencePrefix:m})})]});return u?i.jsx("details",{className:"md-details",open:h,onToggle:g=>f(g.currentTarget.open),children:x}):i.jsx("details",{className:"md-details",children:x})});function st(e,n,t){const{compact:s,interactive:o,streaming:a,onSubmitUiAnswer:r,onRunCommand:c,onOpenFile:l,resolveImageSrc:u,persistenceSessionId:p,persistencePrefix:d}=t;return e.map((h,f)=>{const m=`${n}-${f}`;switch(h.type){case"code":{const x=h.language.trim().toLowerCase();return!s&&x==="openui-lang"?i.jsx(ri,{source:h.code,interactive:o,streaming:a&&!h.closed,onSubmitAnswer:r,onOpenFile:l,persistenceSessionId:p,persistencePrefix:d?`${d}:ui:${m}`:`ui:${m}`},m):x==="diff"||x==="patch"?i.jsx(hi,{code:h.code},m):x==="svg"?i.jsx(mi,{code:h.code},m):x==="mermaid"?i.jsx(gi,{code:h.code},m):i.jsx(tn,{language:h.language,code:h.code,streaming:a&&!h.closed,onRunCommand:c},m)}case"heading":{const x=di(h.text)||void 0,g=B(h.text,m,l,u);return h.level===1?i.jsx("h1",{id:x,className:"md-h1",children:g},m):h.level===2?i.jsx("h2",{id:x,className:"md-h2",children:g},m):h.level===3?i.jsx("h3",{id:x,className:"md-h3",children:g},m):h.level===4?i.jsx("h4",{id:x,className:"md-h4",children:g},m):h.level===5?i.jsx("h5",{id:x,className:"md-h5",children:g},m):i.jsx("h6",{id:x,className:"md-h6",children:g},m)}case"hr":return i.jsx("hr",{className:"md-hr"},m);case"spacer":return i.jsx("div",{className:"md-spacer","aria-hidden":"true"},m);case"htmlImage":return i.jsx("div",{className:"md-html-img-wrap",children:en(m,h.attrs,u,l,!0)},m);case"container":return i.jsx("div",{className:`md-align${h.align?` md-align-${h.align}`:""}`,children:st(h.children,`${m}-c`,t)},m);case"alert":return i.jsx(Ei,{kind:h.kind,lines:h.lines,onOpenFile:l,resolveImageSrc:u},m);case"blockquote":return i.jsx("blockquote",{className:"md-blockquote",children:h.lines.map((x,g)=>i.jsx("p",{children:B(x,`${m}-q-${g}`,l,u)},`${m}-q-${g}`))},m);case"table":return i.jsx(bi,{headers:h.headers,alignments:h.alignments,rows:h.rows,onOpenFile:l,resolveImageSrc:u},m);case"details":return i.jsx(Li,{blockKey:m,summary:h.summary,body:h.body,interactive:o,onSubmitUiAnswer:r,onRunCommand:c,onOpenFile:l,resolveImageSrc:u,persistenceSessionId:p,persistencePrefix:d},m);case"list":{const x=!h.ordered&&h.items.some(v=>v.checked!==void 0),g=h.items.map((v,w)=>{const j=`${m}-li-${w}`,b=v.checked!==void 0;return i.jsxs("li",{className:b?`md-task-item${v.checked?" is-checked":""}`:void 0,children:[b?i.jsxs("div",{className:"md-task-row",children:[i.jsx("span",{className:`md-task-box${v.checked?" is-checked":""}`,"aria-hidden":"true",children:v.checked&&i.jsx(Ae,{size:11,strokeWidth:2.75})}),i.jsx("span",{className:"md-task-text",children:v.lines.map((E,A)=>i.jsxs(L.Fragment,{children:[A>0&&" ",B(E,`${j}-l-${A}`,l,u)]},`${j}-l-${A}`))})]}):i.jsx("span",{className:"md-li-text",children:v.lines.map((E,A)=>i.jsxs(L.Fragment,{children:[A>0&&" ",B(E,`${j}-l-${A}`,l,u)]},`${j}-l-${A}`))}),v.children.length>0&&i.jsx("div",{className:"md-li-children",children:st(v.children,`${j}-ch`,t)})]},j)});return h.ordered?i.jsx("ol",{start:h.start!==1?h.start:void 0,className:"md-list md-ol",children:g},m):i.jsx("ul",{className:`md-list md-ul${x?" md-task-list":""}`,children:g},m)}case"paragraph":return h.lines.length>0&&h.lines.every(g=>vi.test(g))?i.jsx("div",{className:"md-badge-row",children:h.lines.map((g,v)=>i.jsx(L.Fragment,{children:B(g,`${m}-b-${v}`,l,u)},`${m}-b-${v}`))},m):i.jsx("p",{className:"md-p",children:h.lines.map((g,v)=>i.jsxs(L.Fragment,{children:[v>0&&i.jsx("br",{}),B(g,`${m}-p-${v}`,l,u)]},`${m}-p-${v}`))},m)}})}const nn=L.memo(function({content:n,compact:t=!1,interactive:s=!0,streaming:o=!1,onSubmitUiAnswer:a,onRunCommand:r,onOpenFile:c,resolveImageSrc:l,persistenceSessionId:u,persistencePrefix:p}){k.useInsertionEffect(qt,[]);const d=k.useMemo(()=>n?t?n:Ns(n):"",[n,t]),h=k.useMemo(()=>d?Ai(d,!o):[],[d,o]);return n?i.jsx("div",{className:`md-root${t?" is-compact":""}`,children:st(h,"b",{compact:t,interactive:s,streaming:o,onSubmitUiAnswer:a,onRunCommand:r,onOpenFile:c,resolveImageSrc:l,persistenceSessionId:u,persistencePrefix:p})}):null});export{jt as F,nn as M,Bi as a,Mi as b,Sn as c,Pi as d,Oi as g,Ht as h,zi as s,Ft as u};
