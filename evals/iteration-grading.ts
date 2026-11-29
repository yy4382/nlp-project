import type { ShortSample } from './short-translation.ts'

export type Verdict = 'pass' | 'fail' | 'uncertain' | 'invalid'
export type Check = { id: string; verdict: Verdict; source: string; evidence: string | null }
export type Grade = { verdict: Verdict; checks: Check[] }

type Rule = readonly [id: string, source: RegExp, pass: RegExp, fail?: RegExp]
const learnedTransform: Rule = ['training-result', /two learned linear transformations/, /(?:两[个项次种道组]|一对)\s*(?:已(?:经)?(?:学习(?:得|到)?|学得|学到)|(?:经|通过)?(?:训练|学习)(?:得到|获得|到|而得)|训练(?:好|所得)|学得)的?\s*线性变换/u, /可(?:以)?(?:被)?学习的?\s*线性变换/u]
const parameters: Rule = ['matrix-and-bias', /the matrices[^.]+bias vectors[^.]+/, /矩阵\s*\$W_1\$[^。]{0,20}\$W_2\$[^。]{0,24}偏置向量\s*\$b_1\$[^。]{0,20}\$b_2\$/u]
const hidden: Rule = ['hidden-position', /the hidden representation at a particular position in the sequence/, /序列[^。]{0,22}位置[^。]{0,14}隐(?:藏|层)?表示/u]
const transformRules: Rule[] = [learnedTransform, parameters, hidden]
const rules: Record<string, Rule[]> = {
  D01: transformRules,
  C00: transformRules,
  C01: [...transformRules,
    ['no-bias', /version with no bias/, /(?:无|不带|没有|不含)偏(?:置|差)项?的?版本/u, /(?:含有|带有)偏置的版本/u],
    ['relu-alternatives', /replacing the ReLU[\s\S]+?ramachandran2017searching/, /(?:替换|替代|取代)\s*ReLU[^。]{0,200}GELU[^。]{0,160}Swish|将\s*ReLU\s*(?:替换|替代|取代)为?[^。]{0,200}GELU[^。]{0,160}Swish|用[^。]{0,200}GELU[^。]{0,160}Swish[^。]{0,100}(?:替换|替代|取代)\s*ReLU/u]],
  C02: [
    ['trainable', /two learnable linear transformations/, /两[个项次种道组]\s*可(?:以)?(?:被)?(?:学习|训练)的?线性变换/u, /(?:已(?:经)?学到|学习到|训练得到)的线性变换/u],
    ['initialization', /Before training[^.]+; their eventual values are not specified here/, /训练(?:前|之前|开始前)[^。]{0,56}随机[^。]{0,15}初始化[^。]{0,36}(?:不|未)[^。]{0,7}(?:指定|规定|给出|说明)[^。]{0,13}最终/u],
    ['learned-projection', /projection \$P\$ was learned[^.]+/, /投影\s*\$P\$[^。]{0,44}(?:学(?:习)?(?:得|到)|(?:学习|训练)(?:得到|获得))[^。]{0,30}固定/u, /投影\s*\$P\$[^。]{0,14}可学习/u],
    ['updates-only', /Only \$W_1\$ and \$W_2\$ are updated/, /仅|只有|只更新/u]],
  D02: [
    ['learnable-temperature', /a learnable temperature/, /可(?:学习|训练)的温度|温度[^。]{0,10}可(?:学习|训练)/u, /已(?:经)?学(?:习)?得的温度/u],
    ['initial-setting', /initial setting, not a value estimated from data/, /(?:初始|初始化)[^。]{0,38}(?:而非|并非|不是|不)[^。]{0,18}(?:数据|估计)/u]],
  D03: [
    ['frozen-weights', /weights obtained during pretraining and kept those weights fixed/, /预训练[^。]{0,42}权重[^。]{0,30}(?:固定|不变)|权重[^。]{0,40}预训练[^。]{0,42}(?:固定|不变)/u],
    ['trainable-layer', /only the new projection layer was trainable/, /(?:只有|仅有?|唯有)[^。]{0,16}(?:新|新增)[^。]{0,12}投影层[^。]{0,12}可(?:以)?(?:训练|学习)/u]],
  D04: [
    ['candidate-values', /Candidate 1 achieves[^.]+1\/13/, /候选(?:译文|项)?\s*1[^。]{0,85}10\s*\/\s*17[^。]{0,85}候选(?:译文|项)?\s*2[^。]{0,55}1\s*\/\s*13/u],
    ['implausible', /implausible[^.]+of 0/, /(?:不合情理|不合理|不太可信|不可信|不大可信|不合常理)[^。]{0,55}0/u, /不可能/u]],
  D05: [
    ['same-setup', /same code base, model architecture, and training task/, /相同|一致|同样/u],
    ['twelve-each', /encoder and decoder each consist of 12 layers/, /编码器[^。]{0,22}解码器[^。]{0,16}(?:各|均|都)[^。]{0,12}12\s*层/u, /(?:合计|共计|总共)\s*12\s*层/u]],
  D06: [
    ['uncertain-cause', /may reflect the shorter evaluation inputs/, /可能[^。]{0,50}(?:较短|更短|缩短)/u],
    ['long-scope', /do not establish that the method is more accurate on long documents/, /(?:不能|不足以|尚不能|无法|未能)证(?:明|实)[^。]{0,50}(?:长文档|长篇文档|较长文档)/u]],
  V01: [
    ['training-result', /are learned functions of the internal states/, /(?:已(?:经)?学|(?:经|通过)?(?:学习|训练)(?:获得|得|而成|到)|习得|学得)[^。]{0,70}函数|函数[^。]{0,42}(?:经(?:学习|训练)|学习得到|学习得来|学习而来|学得)/u, /可学习的?[^。]{0,34}函数|函数[^。]{0,16}是可学习的/u],
    ['pretrained-bilm', /deep bidirectional language model \(biLM\), which is pre-trained on a large text corpus/, /双向语言模型[^。]{0,78}(?:预训练|预先训练)|(?:预训练|预先训练)[^。]{0,48}双向语言模型/u]],
  V02: [['adaptive-bias', /adaptive bias and gain[^.]+before the non-linearity/, /(?:自适应|可调(?:整|节)?|可学习)[^。]{0,18}偏置[^。]{0,16}增益[^。]{0,38}归一化[^。]{0,16}之后[^。]{0,24}非线性[^。]{0,12}之前/u, /已(?:经)?学得的偏置/u]],
  H01: [
    ['training-result', /weights were fitted on the calibration split/, /校准(?:集|划分|子集|数据)[^。]{0,35}拟合|拟合[^。]{0,33}校准/u, /权重[^。]{0,10}可拟合/u],
    ['fixed-during-eval', /unchanged into the final evaluation; no fitting used the evaluation split/, /(?:保持不变|不变|保持原值|原样|原值)[^。]{0,45}评(?:估|测)|评(?:估|测)[^。]{0,32}(?:不变|原值|原样|保持不变)/u],
    ['no-eval-fitting', /no fitting used the evaluation split/, /(?:未|没有|不)[^。]{0,15}(?:使用|利用)[^。]{0,21}评(?:估|测)[^。]{0,16}拟合|评(?:估|测)[^。]{0,24}(?:未|不|没有)[^。]{0,15}拟合/u]],
  H02: [
    ['fixed-schedule', /fixed cosine schedule/, /固定的?余弦(?:调度|计划)/u],
    ['trainable-threshold', /trainable threshold/, /可(?:训练|学习)的?阈值/u, /(?:已学得|已经训练好|固定的)阈值/u],
    ['unspecified-value', /does not specify what value the threshold will take/, /(?:未|没有|并未|不)[^。]{0,14}(?:指明|指定|给出|说明)[^。]{0,36}(?:阈值|取值|数值)/u]],
  H03: [
    ['training-result', /embeddings learned from the unlabeled corpus fixed/, /无(?:标注|标签)[^。]{0,16}语料[^。]{0,20}(?:学得|学习到|学习得到|学习获得)[^。]{0,32}(?:固定|不变)|(?:学得|学习到|学习得到)[^。]{0,44}嵌入[^。]{0,22}固定/u, /可学习的嵌入/u],
    ['trainable-only', /learnable scalar \$s\$\. Only \$s\$ is updated/, /可学习的?标量\s*\$s\$[\s\S]{0,88}(?:只|仅)[^。]{0,16}(?:更新\s*\$s\$|\$s\$[^。]{0,22}更新)/u]],
  H04: [
    ['can-generate', /decoder can produce this sequence/, /解码器[^。]{0,10}(?:能够|可以|能)生成/u, /不[能可][^。]{0,6}生成/u],
    ['context-scope', /implausible in context\. They do not rule out that it could be appropriate in a different context/, /(?:不合情理|不合理|不可信)[^\n]{0,65}(?:不排除|可能)[^。]{0,39}(?:其他|不同|另一种)?(?:语境|上下文)[^。]{0,22}(?:合适|适合|恰当|适用)/u, /不可能/u]],
  H05: [
    ['checkpoint', /error on the validation set to select the checkpoint/, /验证集[^。]{0,40}(?:误差|错误率)[^。]{0,40}(?:选择|选取)[^。]{0,20}检查点/u],
    ['absolute-not-relative', /difference of 0\.5 percentage points, not a 0\.5 percent relative decrease/, /0\.5\s*个?百分点[^。]{0,24}(?:而非|不是|并非)[^。]{0,36}相对/u]],
  H06: [
    ['inclusive-32', /32 examples or fewer/, /(?:不超过|至多|最多|小于等于|≤)\s*32|32\s*(?:个)?(?:样例|样本|示例)?(?:及以下|或更少|及更少)/u, /(?:少于|小于)\s*32/u],
    ['larger-untested', /did not evaluate larger batches, so the same saving cannot be assumed/, /(?:未|没有)[^。]{0,10}评(?:估|测)[^。]{0,19}更大[^。]{0,55}(?:不能|不可|无法)[^。]{0,26}(?:假定|假设|推断|认为)/u]],
}

const tex = /\\begin\{(?:equation|align)\*?\}[\s\S]*?\\end\{(?:equation|align)\*?\}|(?<!\\)\$[^$\n]+(?<!\\)\$|\\(?:cite[a-z]*|eqref|ref|label)\{[^}]*\}|\\(?:subsection|section|footnote|caption)\*?(?=\{)/gu
const numbers = /(?<![A-Za-z0-9_])\d+(?:[.,/]\d+)*/gu
const signature = (pattern: RegExp, text: string) => (text.match(pattern) ?? []).map(token => token.replace(/\s/g, '')).sort().join('\n')

export function gradeShort(sample: ShortSample, translation: string | null): Grade {
  if (!translation) return { verdict: 'invalid', checks: [] }
  const text = translation.replace(/\s+/g, ' ').trim()
  const checks: Check[] = []
  for (const [id, source, pass, fail] of rules[sample.id] ?? []) {
    const original = sample.text.match(source)?.[0]
    const yes = text.match(pass)?.[0]
    const no = text.match(fail ?? /(?!) /)?.[0]
    checks.push({ id, verdict: !original || (yes && no) ? 'uncertain' : no ? 'fail' : yes ? 'pass' : 'uncertain',
      source: original ?? '', evidence: no ?? yes ?? null })
  }
  const structure = signature(tex, sample.text)
  const observed = signature(tex, translation)
  const expectedNumbers = signature(numbers, sample.text.replace(tex, ''))
  const observedNumbers = signature(numbers, translation.replace(tex, ''))
  checks.push(
    { id: 'tex', verdict: structure === observed ? 'pass' : 'fail', source: structure, evidence: observed },
    { id: 'numbers', verdict: expectedNumbers === observedNumbers ? 'pass' : 'fail', source: expectedNumbers, evidence: observedNumbers },
  )
  const verdict = checks.some(check => check.verdict === 'fail') ? 'fail'
    : !rules[sample.id] || checks.some(check => check.verdict !== 'pass') ? 'uncertain' : 'pass'
  return { verdict, checks }
}

export const validationCases: ShortSample[] = [
  { id: 'V01', format: 'text', text: 'Our word vectors are learned functions of the internal states of a deep bidirectional language model (biLM), which is pre-trained on a large text corpus.' },
  { id: 'V02', format: 'text', text: 'Like batch normalization, we also give each neuron its own adaptive bias and gain which are applied after the normalization but before the non-linearity.' },
]