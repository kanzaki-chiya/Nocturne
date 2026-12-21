package io.github.kanzaki_chiya.nocturne.remote

import org.junit.Assert.assertEquals
import org.junit.Test

class SessionNotificationsTest {
  @Test fun assistantAndApprovalCoexistAndDismissTogether() {
    val visible = mutableMapOf<String, String>()
    fun show(host: String, kind: String) {
      visible[SessionNotifications.tag(host, "s", kind)] = kind
    }
    show("a", "assistant")
    show("a", "attention")
    show("b", "done")
    show("b", "error")
    assertEquals(listOf("assistant", "attention", "error"), visible.values.toList())
    SessionNotifications.dismissTags("a", "s") { visible.remove(it) }
    assertEquals(listOf("error"), visible.values.toList())
  }

  @Test fun publicCategories() {
    assertEquals("已通知", SessionNotifications.publicCategory("assistant"))
    assertEquals("需要确认", SessionNotifications.publicCategory("attention"))
    assertEquals("已完成", SessionNotifications.publicCategory("done"))
  }
}
