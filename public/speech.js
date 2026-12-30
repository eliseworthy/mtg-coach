const NUM = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'];
const COLOR = { W: 'white', U: 'blue', B: 'black', R: 'red', G: 'green', C: 'colorless', S: 'snow', X: 'X', P: 'Phyrexian' };
const number = n => NUM[Number(n)] ?? n;
function stat(n) {
  const sign = n.startsWith('+') ? 'plus ' : /^[-−]/.test(n) ? 'minus ' : '';
  return sign + number(n.replace(/^[+−-]/, ''));
}

// Make chat text sound right out loud: "{2}{G}" → "two green", drop card ids.
export function speechText(text) {
  return String(text).normalize('NFC')
    .replace(/^\s*(?:[-*•]|\d+\.)\s+/gm, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\bFíli\b/gi, 'Fee-lee')
    .replace(/\bDáin\b/gi, 'Dane')
    .replace(/\bVõx\b/gi, 'Vox')
    .replace(/\bETBs\b/g, 'enters the battlefield')
    .replace(/\bETB\b/g, 'enter the battlefield')
    .replace(/\bP\/T\b/gi, 'power and toughness')
    .replace(/\bCMC\b/g, 'mana value')
    .replace(/\bMTG\b/g, 'Magic')
    .replace(/(?<![\w/])([+−-]?\d+)\/([+−-]?\d+)(?![\w/])/g,
      (_, p, t) => stat(p) + (/^[+−-]/.test(t) ? ', ' : ' ') + stat(t))
    .replace(/\{2\/([WUBRG])\}/g, (_, color) => ' two or ' + COLOR[color] + ' ')
    .replace(/<\/?coach>/gi, ' ')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/\s*\((?:[ctp]\d+(?:,\s*)?)+\)/g, '')
    .replace(/\b[ctp]\d+\b\s*/g, '')
    .replace(/\{T\}/g, ' tap ')
    .replace(/\{Q\}/g, ' untap ')
    .replace(/\{(\d+)\}/g, (_, n) => ` ${NUM[Number(n)] || n} `)
    .replace(/\{([WUBRGC])\/([WUBRGCP])\}/g, (_, a, b) => ` ${COLOR[a]} or ${COLOR[b]} `)
    .replace(/\{([WUBRGCSXP])\}/g, (_, c) => ` ${COLOR[c]} `)
    .replace(/[*_#`>|]/g, '')
    .replace(/\s+([.,!?;:])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}
