import jquery from 'jquery'

const globalWindow = window as unknown as {
  $: typeof jquery
  jQuery: typeof jquery
}

globalWindow.$ = jquery
globalWindow.jQuery = jquery
