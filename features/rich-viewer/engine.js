// Loaded in a private JS context with no network, filesystem, DOM, or module API.
var console = {log(){}, warn(){}, error(){}};
var setTimeout = (fn) => { Promise.resolve().then(fn); }, clearTimeout = () => {};
var MathJax = {
  startup: {typeset:false},
  svg: {fontCache:'none'},
  tex: {packages:['base','ams','boldsymbol','braket','cancel','mathtools'],
        maxBuffer: 16384, maxMacros: 1000},
  options: {enableMenu:false}
};
function render(s) {
  const M = MathJax;
  M.texReset();
  const node = M.tex2svg(s,{display:true});
  let out=M.startup.adaptor.outerHTML(node);
  if (out.includes('data-mjx-error') || out.length>3000000) return '';
  return out.slice(out.indexOf('<svg '),out.lastIndexOf('</svg>')+6)
            .replace(/currentColor/g,'#eff4fa').replace(/\n/g,' ');
}
