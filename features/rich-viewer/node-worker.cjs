// Linux fallback. Run trusted MathJax components with no Node APIs exposed.
const fs=require('fs'),vm=require('vm'),reader=require('readline');
const box=vm.createContext({}, {codeGeneration:{strings:false, wasm:false}});
vm.runInContext(process.argv.slice(2).map(f=>fs.readFileSync(f,'utf8')).join(';\n'),box);
reader.createInterface({input:process.stdin,terminal:false}).on('line',line=>{
  try { box.tex=JSON.parse(line); process.stdout.write(vm.runInContext('render(tex)',box,{timeout:1800})+'\n'); }
  catch(e) { process.stdout.write('\n'); }
});
