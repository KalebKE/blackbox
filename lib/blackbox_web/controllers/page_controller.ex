defmodule BlackboxWeb.PageController do
  use BlackboxWeb, :controller

  # `/` redirects to the Ledger — blackbox has no landing page of its own.
  def home(conn, _params) do
    redirect(conn, to: ~p"/ledger")
  end
end
