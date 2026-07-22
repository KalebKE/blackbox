defmodule BlackboxWeb.PageControllerTest do
  use BlackboxWeb.ConnCase

  test "GET / redirects to /ledger", %{conn: conn} do
    conn = get(conn, ~p"/")
    assert redirected_to(conn) == "/ledger"
  end
end
