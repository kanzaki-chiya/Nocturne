; ADR-0155：卸载 Nocturne 时删掉用户浏览器扩展的原生消息登记与复制出的本机程序。
; 标签与网页由用户自己保留；用户层网站规则留在配置里，不在卸载时删除。
!macro NSIS_HOOK_PREUNINSTALL
  DeleteRegKey HKCU "Software\Google\Chrome\NativeMessagingHosts\io.github.kanzaki_chiya.nocturne"
  DeleteRegKey HKCU "Software\Microsoft\Edge\NativeMessagingHosts\io.github.kanzaki_chiya.nocturne"
  RMDir /r "$LOCALAPPDATA\io.github.kanzaki-chiya.nocturne\user-browser\host"
!macroend
