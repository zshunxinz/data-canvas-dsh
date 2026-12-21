const echarts = require('echarts')
const init = () => echarts.init(null, null, { renderer: 'svg', ssr: true, width: 600, height: 300 })
const cases = {
  'full bar': { xAxis: { type: 'category', data: ['a','b','c'] }, yAxis: { type: 'value' }, series: [{ type: 'bar', data: [1,2,3] }] },
  'trimmed preview': { xAxis: { data: ['a','b'] }, series: [{ name: 's', type: 'bar', data: [1,2], total_points: 2 }] },
  'pairs bar': { xAxis: { type: 'category' }, yAxis: { type: 'value' }, series: [{ type: 'bar', data: [['a', 1], ['b', 2]] }] },
  'heatmap no visualMap': { xAxis: { type: 'category', data: ['a','b'] }, yAxis: { type: 'category', data: ['x','y'] }, series: [{ type: 'heatmap', data: [[0,0,1],[1,1,2]] }] },
  'line pairs': { series: [{ type: 'line', data: [['a', 1], ['b', 2]] }] },
  'theme null': { series: [{ type: 'bar', data: [1,2] }] },
}
for (const [name, option] of Object.entries(cases)) {
  try {
    const chart = init()
    chart.setOption(option, true)
    console.log(name, '-> ok')
    chart.dispose()
  } catch (error) { console.log(name, '-> THROW', error.message) }
}
try {
  const chart = echarts.init(null, undefined, { renderer: 'svg', ssr: true, width: 300, height: 200 })
  console.log('init with undefined theme: ok')
  chart.dispose()
} catch (error) { console.log('init undefined theme THROW', error.message) }
