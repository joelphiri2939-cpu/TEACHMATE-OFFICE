/* TeachMate Native Notation Engine
 * Offline-first structured inline notation. No KaTeX, MathJax or network runtime.
 */
(function (global) {
  'use strict';
  if (global.TMNotation) return;
  var ACTIVE = null, RANGE = null, INSTALLED = [];
  var TAGS = {SPAN:1,SUP:1,SUB:1,BR:1,DIV:1,P:1};
  var CLASSES = {'tmn-frac':1,'tmn-num':1,'tmn-den':1,'tmn-root':1,'tmn-root-body':1,'tmn-matrix':1,'tmn-row':1,'tmn-cell':1,'tmn-text':1,'tmn-chem':1};
  function cleanNode(node, out) {
    if (node.nodeType === 3) { out.appendChild(document.createTextNode(node.nodeValue)); return; }
    if (node.nodeType !== 1 || !TAGS[node.tagName]) { Array.prototype.forEach.call(node.childNodes || [], function (n) { cleanNode(n,out); }); return; }
    var el=document.createElement(node.tagName.toLowerCase());
    var cls=(node.getAttribute('class')||'').split(/\s+/).filter(function(c){return CLASSES[c];}).join(' ');
    if(cls) el.className=cls;
    Array.prototype.forEach.call(node.childNodes,function(n){cleanNode(n,el);});
    out.appendChild(el);
  }
  function safeHTML(value) {
    var box=document.createElement('div');
    if (!value) return box;
    var src=document.createElement('template');
    try { src.innerHTML=String(value); Array.prototype.forEach.call(src.content.childNodes,function(n){cleanNode(n,box);}); }
    catch(e){ box.textContent=String(value); }
    return box;
  }
  function serialize(editor) { return safeHTML(editor.innerHTML).innerHTML; }
  function selectionSave(editor) {
    var sel=global.getSelection();
    if(sel && sel.rangeCount && editor.contains(sel.anchorNode)) RANGE=sel.getRangeAt(0).cloneRange();
  }
  function restore(editor) {
    editor.focus();
    var sel=global.getSelection();
    if(sel && RANGE && editor.contains(RANGE.startContainer)) { sel.removeAllRanges(); sel.addRange(RANGE); }
    else { var r=document.createRange(); r.selectNodeContents(editor); r.collapse(false); if(sel){sel.removeAllRanges();sel.addRange(r);} }
  }
  function node(html) { var t=document.createElement('template'); t.innerHTML=html; return t.content.firstChild; }
  function insert(editor, html, targetClass) {
    restore(editor);
    var el=node(html), sel=global.getSelection(), range;
    if(sel && sel.rangeCount && editor.contains(sel.anchorNode)) { range=sel.getRangeAt(0); range.deleteContents(); range.insertNode(el); }
    else editor.appendChild(el);
    var target=targetClass ? el.querySelector(targetClass==='sup'||targetClass==='sub'?targetClass:'.'+targetClass) : el;
    if(target){ var r=document.createRange(); r.selectNodeContents(target); r.collapse(false); sel.removeAllRanges(); sel.addRange(r); RANGE=r.cloneRange(); }
    else { var r2=document.createRange(); r2.setStartAfter(el); r2.collapse(true); sel.removeAllRanges(); sel.addRange(r2); RANGE=r2.cloneRange(); }
    editor.dispatchEvent(new Event('input',{bubbles:true}));
  }
  var groups=[
    {name:'Simultaneous equations',items:[['Two equations','<span class="tmn-matrix"><span class="tmn-row"><span class="tmn-cell">a₁x+b₁y=c₁</span></span><span class="tmn-row"><span class="tmn-cell">a₂x+b₂y=c₂</span></span></span>','tmn-cell'],['Equation system','{ x+y=0<br>2x−y=0 }']]},
    {name:'Fractions & structures',items:[['Fraction','<span class="tmn-frac"><span class="tmn-num"> </span><span class="tmn-den"> </span></span>','tmn-num'],['Square root','<span class="tmn-root">√<span class="tmn-root-body"> </span></span>','tmn-root-body'],['Nth root','<span class="tmn-root">ⁿ√<span class="tmn-root-body"> </span></span>','tmn-root-body'],['Absolute value','| |'],['Brackets','( )'],['Matrix 2×2','<span class="tmn-matrix"><span class="tmn-row"><span class="tmn-cell"> </span><span class="tmn-cell"> </span></span><span class="tmn-row"><span class="tmn-cell"> </span><span class="tmn-cell"> </span></span></span>','tmn-cell']]},
    {name:'Powers, indices & logs',items:[['Superscript','x<sup> </sup>','sup'],['Subscript','x<sub> </sub>','sub'],['Logarithm','logₐ( )'],['Natural logarithm','ln( )'],['Exponential','e^'],['Power of ten','10ⁿ']]},
    {name:'Arithmetic & algebra',items:[['Plus','+'],['Minus','−'],['Multiply','×'],['Divide','÷'],['Plus or minus','±'],['Equals','='],['Not equal','≠'],['Proportional','∝'],['Infinity','∞'],['Therefore','∴']]},
    {name:'Relations & sets',items:[['Less than or equal','≤'],['Greater than or equal','≥'],['Approximately','≈'],['Equivalent','≡'],['Element of','∈'],['Not element','∉'],['Subset','⊂'],['Union','∪'],['Intersection','∩'],['Empty set','∅'],['All real numbers','ℝ']]},
    {name:'Geometry & trigonometry',items:[['Angle','∠'],['Degrees','°'],['Pi','π'],['Perpendicular','⊥'],['Parallel','∥'],['Sine','sin( )'],['Cosine','cos( )'],['Tangent','tan( )']]},
    {name:'Calculus',items:[['Integral','∫'],['Double integral','∬'],['Summation','∑'],['Limit','lim'],['Derivative','dy/dx'],['Partial derivative','∂'],['Delta','Δ'],['Nabla','∇']]},
    {name:'Probability & statistics',items:[['Probability','P(A)'],['Mean','x̄'],['Variance','σ²'],['Standard deviation','σ'],['Combination','ⁿCᵣ'],['Permutation','ⁿPᵣ'],['Approximately distributed','~'],['Set complement','A′']]},
    {name:'Vectors',items:[['Vector arrow','<span class="tmn-text">v⃗</span>'],['Vector bold','𝐯'],['Magnitude','|v⃗|'],['Dot product','·'],['Cross product','×'],['Unit vector','î'],['J direction','ĵ'],['K direction','k̂']]},
    {name:'Chemistry',items:[['Reaction arrow','→'],['Reversible reaction','⇌'],['Equilibrium','⇄'],['Plus separator','+'],['Subscript','H<sub> </sub>','sub'],['Superscript charge','Na<sup>+</sup>'],['State solid','(s)'],['State liquid','(l)'],['State gas','(g)'],['Aqueous','(aq)']]},
    {name:'SI base units',items:[['Metre (length)','m'],['Kilogram (mass)','kg'],['Second (time)','s'],['Ampere (current)','A'],['Kelvin (temperature)','K'],['Mole (amount)','mol'],['Candela (luminous intensity)','cd']]},
    {name:'SI derived units',items:[['Hertz','Hz'],['Newton','N'],['Pascal','Pa'],['Joule','J'],['Watt','W'],['Coulomb','C'],['Volt','V'],['Ohm','Ω'],['Siemens','S'],['Farad','F'],['Weber','Wb'],['Tesla','T'],['Henry','H'],['Lumen','lm'],['Lux','lx'],['Becquerel','Bq'],['Gray','Gy'],['Sievert','Sv']]},
    {name:'SI prefixes',items:[['Quetta (10³⁰)','Q'],['Ronna (10²⁷)','R'],['Yotta (10²⁴)','Y'],['Zetta (10²¹)','Z'],['Exa (10¹⁸)','E'],['Peta (10¹⁵)','P'],['Tera (10¹²)','T'],['Giga (10⁹)','G'],['Mega (10⁶)','M'],['Kilo (10³)','k'],['Hecto (10²)','h'],['Deca (10¹)','da'],['Deci (10⁻¹)','d'],['Centi (10⁻²)','c'],['Milli (10⁻³)','m'],['Micro (10⁻⁶)','μ'],['Nano (10⁻⁹)','n'],['Pico (10⁻¹²)','p'],['Femto (10⁻¹⁵)','f']]},
    {name:'Compound units & superscripts',items:[['Square metre','m<sup>2</sup>'],['Cubic metre','m<sup>3</sup>'],['Metres per second','m/s'],['Kilometres per hour','km/h'],['Kilograms per cubic metre','kg/m<sup>3</sup>'],['Newton metre','N·m'],['Joule per kilogram','J/kg'],['Per second','s<sup>−1</sup>'],['Micrometre','μm'],['Millimetre','mm']]}
  ];
  function install(root) {
    if(!root) return;
    if(root.__tmNotationInstalled && root.querySelector('.tmn-launch') && root.querySelector('.tmn-panel')) return;
    root.__tmNotationInstalled=true; INSTALLED.push(root);
    var host=root.querySelector('.tma-top') || root.querySelector('.tmhw-top-actions') || root.querySelector('.tmh-ws-bar') || root;
    var button=document.createElement('button');
    button.type='button'; button.className='tmn-launch'; button.setAttribute('aria-label','Open mathematics and science notation'); button.title='Notation toolbox'; button.textContent='∑';
    var panel=document.createElement('div'); panel.className='tmn-panel'; panel.hidden=true; panel.setAttribute('role','dialog'); panel.setAttribute('aria-label','Notation toolbox');
    var head=document.createElement('div'); head.className='tmn-panel-head'; head.innerHTML='<strong>Notation toolbox</strong><button type="button" class="tmn-close" aria-label="Close">×</button>';
    var search=document.createElement('input'); search.type='search'; search.className='tmn-search'; search.placeholder='Find a symbol, unit or notation…';
    var body=document.createElement('div'); body.className='tmn-panel-body';
    panel.appendChild(head);panel.appendChild(search);panel.appendChild(body);
    function paint(query){
      body.textContent=''; var q=(query||'').toLowerCase();
      groups.forEach(function(g){
        var items=g.items.filter(function(it){return !q || (g.name+' '+it[0]+' '+it[1]).toLowerCase().indexOf(q)>=0;});
        if(!items.length)return;
        var section=document.createElement('section'), title=document.createElement('h4');title.textContent=g.name;section.appendChild(title);
        var grid=document.createElement('div');grid.className='tmn-grid';
        items.forEach(function(it){
          var b=document.createElement('button');b.type='button';b.className='tmn-symbol';b.title=it[0];b.setAttribute('aria-label',it[0]);
          if(it[1].indexOf('<')>=0)b.innerHTML=it[1];else b.textContent=it[1];
          b.addEventListener('mousedown',function(e){e.preventDefault();});
          b.addEventListener('click',function(){if(!ACTIVE)return;insert(ACTIVE,it[1],it[2]);panel.hidden=true;});
          grid.appendChild(b);
        });section.appendChild(grid);body.appendChild(section);
      });
      if(!body.childNodes.length){var p=document.createElement('p');p.textContent='No matching notation.';body.appendChild(p);}
    }
    paint('');
    search.addEventListener('input',function(){paint(search.value);});
    head.querySelector('button').addEventListener('click',function(){panel.hidden=true;});
    button.addEventListener('click',function(){if(!ACTIVE){panel.hidden=!panel.hidden;return;}panel.hidden=!panel.hidden;if(!panel.hidden){search.value='';paint('');search.focus();}});
    host.appendChild(button);root.appendChild(panel);
  }
  function enhance(textarea) {
    if(!textarea || textarea.__tmNotation) return;
    textarea.__tmNotation=true;
    var editor=document.createElement('div');editor.className='tmn-editor';editor.contentEditable=textarea.matches && textarea.matches(':disabled')?'false':'true';editor.setAttribute('role','textbox');editor.setAttribute('aria-multiline','true');editor.setAttribute('aria-label',textarea.getAttribute('aria-label')||textarea.getAttribute('placeholder')||'Answer with text and notation');
    editor.innerHTML=safeHTML(textarea.value).innerHTML;
    textarea.hidden=true;
    textarea.parentNode.insertBefore(editor,textarea);
    function sync(){textarea.value=serialize(editor);textarea.dispatchEvent(new Event('input',{bubbles:true}));selectionSave(editor);}
    editor.addEventListener('focus',function(){ACTIVE=editor;});
    editor.addEventListener('keyup',function(){selectionSave(editor);});
    editor.addEventListener('mouseup',function(){selectionSave(editor);});
    editor.addEventListener('input',sync);
    editor.addEventListener('paste',function(e){e.preventDefault();var txt=(e.clipboardData||global.clipboardData).getData('text/plain');document.execCommand('insertText',false,txt);});
    textarea.__tmNotationRefresh=function(){var v=textarea.value||'';if(serialize(editor)!==safeHTML(v).innerHTML)editor.innerHTML=safeHTML(v).innerHTML;};
    if(textarea.matches && textarea.matches(':disabled'))editor.contentEditable='false';
  }
  function enhanceAll(root){if(!root)return;Array.prototype.forEach.call(root.querySelectorAll('textarea[data-tm-notation]'),enhance);install(root.closest('.tma-studio')||root.closest('.tmhw')||root);}
  function renderInto(target,value){if(!target)return;target.innerHTML=safeHTML(value).innerHTML;}
  global.TMNotation=Object.freeze({version:'1.0.0',install:install,enhance:enhance,enhanceAll:enhanceAll,renderInto:renderInto});
})(window);
